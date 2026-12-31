// From frontend, after npm run build (or build-desktop.mjs dev -- native).
// Set QUALITY_QA_PYTHON to a Python interpreter with the backend test dependencies.
import { chromium, expect as baseExpect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

const expect = baseExpect.configure({ timeout: 12000 });
async function freePort() {
  const probe = createServer();
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

const native = process.argv.includes('--native');
const workflows = process.argv.includes('--workflow-sharing');
const scopes = process.argv.includes('--scopes');
const reading = process.argv.includes('--reading');
const redisPort = Number(process.env.READING_QA_REDIS_PORT);
if (reading && (!Number.isInteger(redisPort) || redisPort < 1024 || redisPort > 65535)) throw new Error('Set READING_QA_REDIS_PORT to the loopback port of the disposable QA Redis instance.');
const qaRoot = await mkdtemp(path.join(tmpdir(), 'geiit-doc-quality-'));
const backendPort = await freePort();
const backend = 'http://127.0.0.1:' + backendPort;
const service = spawn(process.env.QUALITY_QA_PYTHON || 'python',
  ['-c', "import runpy; runpy.run_path('tests/document_quality_qa_server.py', run_name='__main__')"], {
    cwd: path.resolve('../backend'), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env, QUALITY_QA_DIR: qaRoot, QUALITY_QA_PORT: String(backendPort),
      SCOPES_QA: scopes ? '1' : '0',
      READING_QA: reading ? '1' : '0',
      DATABASE_URL: 'postgresql+psycopg://127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:' + (reading ? redisPort : 1) + '/15',
      DEBUG: 'false', PYTHONUTF8: '1',
    },
  });
let failure = '', page, browser, app, profile;
service.stderr.on('data', data => { failure = (failure + data).slice(-2500); });
service.on('error', err => { failure = err.message; });
const errors = [], checks = [], calls = [];
try {
  await expect.poll(async () => {
    if (service.exitCode !== null) throw new Error('Fixture exited');
    try { return (await (await fetch(backend + '/healthz')).json()).fixture; } catch { return ''; }
  }, { timeout: 30000 }).toBe('quality');
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  let context;
  if (native) {
    profile = await mkdtemp(path.join(tmpdir(), 'geiit-doc-webview-'));
    app = spawn(path.resolve('src-tauri/target-dev/release/geiit-workbench.exe'), [], {
      windowsHide: true, stdio: 'ignore', env: {
        ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' + port,
      },
    });
    await expect.poll(async () => {
      try { browser = await chromium.connectOverCDP(base, { timeout: 700 }); return true; } catch { return false; }
    }, { timeout: 25000 }).toBe(true);
    context = browser.contexts()[0];
    page = context.pages()[0] ?? await context.waitForEvent('page');
  } else {
    app = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner',
      '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { windowsHide: true, stdio: 'ignore' });
    await expect.poll(async () => { try { return (await fetch(base)).ok; } catch { return false; } }).toBe(true);
    browser = await chromium.launch();
    context = await browser.newContext({ viewport: { width: 1240, height: 840 } });
    page = await context.newPage();
  }
  let actor = 'member', dropUpload = true;
  const user = () => ({
    id: actor === 'member' ? 2 : actor === 'siteadmin' ? 4 : 3, username: actor, email: actor + '@example.test',
    user_type: 'regular', is_active: true, is_superuser: actor === 'siteadmin', created_at: '2026-12-01T00:00:00',
  });
  page.setDefaultTimeout(12000);
  page.on('pageerror', e => errors.push(e.message));
  await context.routeWebSocket('**/ws/notifications', () => {});
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/v1/')) {
      if (!reading && url.pathname === '/api/v1/chat/conversations') return route.fulfill({ json: { items: [], total: 0, page: 1, page_size: 20 } });
      if (url.pathname.startsWith('/api/v1/documents/folders')) return route.fulfill({ json: { items: [], total: 0 } });
      if (url.pathname.startsWith('/api/v1/documents') || reading && /^\/api\/v1\/(document-chat|chat)\//.test(url.pathname)
        || (workflows || scopes || reading) && /^\/api\/v1\/(organizations|capabilities)(?:\/|$)/.test(url.pathname)) {
        const response = await route.fetch({ url: backend + url.pathname + url.search,
          headers: { ...req.headers(), 'x-qa-user': actor } });
        const result = scopes && url.pathname === '/api/v1/documents' ? await response.json() : null;
        calls.push([actor, req.method(), url.pathname, response.status(),
          ...(result ? [{ scope: url.searchParams.get('scope'), cursor: url.searchParams.get('cursor'),
            first: result.items?.[0]?.id, next: result.next_cursor }] : [])]);
        if (dropUpload && url.pathname.endsWith('/replacement') && response.status() === 201) {
          dropUpload = false;
          return route.abort('failed');
        }
        return route.fulfill({ response });
      }
      return route.fulfill({ json: url.pathname.endsWith('/auth/me') ? user() : [] });
    }
    if (['https:', 'http:'].includes(url.protocol) && !['tauri.localhost', '127.0.0.1', 'ipc.localhost'].includes(url.hostname)) return route.abort();
    return route.continue();
  });
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = page.getByRole('region', { name: '文档质量处理' });
  const openAs = async (role, target = workflows ? '/workbench' : '/documents') => {
    actor = role;
    await page.evaluate(({ person, server, target }) => {
      localStorage.setItem('kb_account_server', server);
      localStorage.setItem('kb_auth_server', server);
      localStorage.setItem('kb_auth_tokens', JSON.stringify({ access_token: 'synthetic-document-qa', refresh_token: 'fixture' }));
      localStorage.setItem('kb_auth_user', JSON.stringify(person));
      history.replaceState({}, '', target);
    // Use an intercepted test origin; WebView2 permits HTTPS but not random HTTP ports.
    }, { person: user(), server: 'https://quality.example.test/api/v1', target });
    await page.reload();
    if (!workflows && !scopes && !reading) await expect(page.getByText('report.txt', { exact: true }).first()).toBeVisible();
  };
  if (!native) await page.goto(base + '/workbench');
  if (reading) {
    const { verifyReading } = await import('./document-reading.qa.mjs');
    await verifyReading({ backend, openAs, page, button, expect, native, checks, calls });
  } else if (scopes) {
    const { verifyScopes } = await import('./document-scopes.qa.mjs');
    await verifyScopes({ backend, openAs, page, button, expect, native, checks, calls });
  } else if (workflows) {
    const { verifyWorkflowSharing } = await import('./workflow-sharing.qa.mjs');
    await verifyWorkflowSharing({ backend, openAs, page, button, expect, native, checks, calls });
  } else await checkQuality();
  async function checkQuality() {
    await openAs('member');
    await button('预览').click();
    await expect(button('查看提取内容')).toHaveCount(0);
    await button('请求管理者处理').click();
    await expect(panel).toContainText('已请求处理');
    checks.push('member request and access');
    await openAs('manager');
    const inbox = page.getByLabel('待我处理的质量请求');
    await inbox.check();
    await button('预览').click();
    await button('查看提取内容').click();
    await expect(panel).toContainText('合成材料缺少正文');
    await expect(panel).toContainText('示例组织');
    checks.push('manager inbox and extract');
    const upload = async (name, content) => {
      await panel.locator('input[type=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
      await button('确认替换').click();
    };
    const finish = async ok => {
      const response = await fetch(backend + '/__qa__/finish', { method: 'POST' });
      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual({ status: ok ? 'completed' : 'low_quality', source_retired: ok,
        request_open: !ok, count: ok ? 1 : 0 });
    };
    await upload('missing.txt', 'empty extraction');
    await button('查询上传结果').click();
    await expect(button('查看原件')).toBeVisible();
    expect(calls.filter(([, , url]) => url.endsWith('/replacement'))).toHaveLength(1);
    expect(calls.filter(([, , url]) => url.includes('/uploads/'))).toHaveLength(1);
    checks.push('lost response resolved without resubmitting');
    await finish(false);
    await expect(page.getByText(/未提取到可检索的正文片段/)).toBeVisible();
    await expect(button('确认替换')).toHaveCount(0);
    await expect(button('重新处理')).toBeVisible();
    await button('查看原件').click();
    await expect(button('查看替换件')).toBeVisible();
    await expect(button('删除文档')).toHaveCount(0);
    await button('查看替换件').click();
    page.once('dialog', dialog => dialog.accept());
    await button('移除替换件').click();
    await expect(panel).toHaveCount(0);
    checks.push('no usable chunks keep source, remove only candidate');
    await button('预览').click();
    await expect(panel).toContainText('收到质量请求');
    await upload('revised.txt', 'approved project reference text');
    await expect(button('查看原件')).toBeVisible();
    await finish(true);
    await expect(page.getByText(/approved project reference text/)).toBeVisible();
    await button('关闭预览').click();
    await expect(page.getByText('report.txt', { exact: true })).toHaveCount(0);
    await expect(button('预览')).toHaveCount(0);
    await inbox.uncheck();
    await expect(page.getByText('revised.txt', { exact: true })).toBeVisible();
    await expect(button('预览')).toHaveCount(1);
    if (!native) {
      await page.setViewportSize({ width: 390, height: 800 });
      await button('预览').click();
      await expect(page.getByText(/approved project reference text/)).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    checks.push('replacement activated and inbox cleared');
  }
  // A successful organization change may still be refreshing the member list.
  await page.waitForLoadState('networkidle');
  await context.unrouteAll({ behavior: 'wait' });
  expect(calls.filter(([, , , status]) => status >= 400)).toEqual(reading ? [
    ['member', 'POST', '/api/v1/document-chat/find', 404],
    ['member', 'POST', '/api/v1/document-chat/ask/stream', 404],
  ] : []);
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ target: native ? 'WebView2' : 'Chromium', checks, requests: calls.length }));
} catch (error) {
  console.error({ checks, errors, message: error.message.slice(0, 450), calls: JSON.stringify(calls.slice(-10)), fixture: failure,
    visible: await page?.locator('body').innerText({ timeout: 1000 }).catch(() => '') });
  throw error;
} finally {
  await page?.context().unrouteAll({ behavior: 'wait' }).catch(() => {});
  await browser?.close().catch(() => {});
  for (const child of [app, service]) {
    if (child?.pid && child.exitCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
  }
  for (const dir of [profile, qaRoot]) {
    if (dir && path.dirname(dir) === path.resolve(tmpdir()) && path.basename(dir).startsWith('geiit-doc-')) {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    }
  }
}
