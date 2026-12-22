// Offline only: seed one CacheStorage origin from an existing QA profile into a new
// temporary profile. Never copy a user profile, IndexedDB, cookies or app settings.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

const native = process.argv.includes('--native');
const cache = path.resolve(process.env.LOCAL_KB_QA_CACHE ?? '');
if (path.basename(path.dirname(cache)) !== 'CacheStorage' || !/^[a-f0-9]{40}$/.test(path.basename(cache))) {
  throw new Error('Set LOCAL_KB_QA_CACHE to one pre-verified offline QA CacheStorage origin directory.');
}
const origin = 'http://127.0.0.1:1422';
const workspace = await realpath(path.resolve('../..'));
await mkdir(path.join(workspace, '.tools'), { recursive: true });
const temp = await realpath(path.join(workspace, '.tools'));
if (path.dirname(temp) !== workspace) throw new Error('Unexpected QA directory.');
const profile = await mkdtemp(path.join(temp, 'geiit-local-recovery-'));
const seed = path.join(profile, native ? 'EBWebView' : '', 'Default', 'Service Worker', 'CacheStorage', path.basename(cache));
const failures = [], checks = [];
let app, browser, context, page;
const button = name => page.getByRole('button', { name, exact: true });
const click = name => button(name).click();
async function status(text) {
  await expect(page.locator('.lk-status').filter({ hasText: text }).or(page.locator('.lk-error')).first()).toBeVisible({ timeout: 90000 });
  await expect(page.locator('.lk-status')).toContainText(text);
}
const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
const password = 'local-fixture-only';
async function open() {
  if (native) {
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    app = spawn(path.resolve('src-tauri/target-dev/release/geiit-workbench.exe'), [], { windowsHide: true, stdio: 'ignore', env: {
      ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' + port,
    } });
    await expect.poll(async () => {
      try { browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 750 }); return true; } catch { return false; }
    }, { timeout: 20000 }).toBe(true);
    context = browser.contexts()[0];
  } else context = await chromium.launchPersistentContext(profile, { headless: true, serviceWorkers: 'block' });
  page = context.pages()[0] ?? await context.waitForEvent('page');
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => failures.push(error.message));
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/v1/') || (/^https?:$/.test(url.protocol)
      && !['tauri.localhost', 'ipc.localhost', '127.0.0.1'].includes(url.hostname))) {
      failures.push(url.hostname); return route.abort();
    }
    return route.continue();
  });
  if (native) await page.getByRole('link', { name: '本地知识库', exact: true }).click();
  else await page.goto(origin + '/local-knowledge');
}
async function close() {
  if (!native) await context?.close();
  else {
    await browser?.close().catch(() => {});
    if (app?.exitCode === null) app.kill();
  }
  context = browser = app = page = undefined;
}
async function restartLocked() {
  console.log('Relaunching after:', await page.locator('.lk-job small').textContent());
  await close(); await open();
  await expect(button('解锁本机索引')).toBeVisible();
  await expect(page.locator('.lk-job, .lk-file')).toHaveCount(0);
  await page.getByLabel('索引口令', { exact: true }).fill(password);
  await click('解锁本机索引'); await status('已解锁');
  expect(page.workers().filter(w => w.url().includes('embedding.worker'))).toHaveLength(0);
}
async function checkSearch() {
  await page.getByLabel('本地检索问题').fill('安全培训'); await click('本地检索');
  await expect(page.locator('.lk-search > article').first()).toContainText('安全培训', { timeout: 20000 });
}
try {
  await cp(cache, seed, { recursive: true, force: false, errorOnExist: true });
  await open();
  await expect(button('启用模型 / 按配置重建')).toBeEnabled();
  const cached = await page.evaluate(async () => (await (await caches.open('geiit-local-models-v1')).keys()).length);
  expect(cached).toBe(4);
  await click('启用模型 / 按配置重建'); await status('模型已就绪');
  await click('关闭本地模型');
  await page.locator('summary').filter({ hasText: '本机索引保护' }).click();
  await page.getByLabel('索引口令', { exact: true }).fill(password);
  await page.getByLabel('确认索引口令', { exact: true }).fill(password);
  await click('加密本机索引'); await status('已加密');
  await click('启用模型 / 按配置重建'); await status('模型已就绪');
  const docs = Array.from({ length: 5 }, (_, i) => file('培训' + i + '.txt', '员工安全培训制度，第' + i + '章。'));
  await page.getByLabel('选择本地文档').setInputFiles([...docs, file('空白.txt', ' '), docs[0],
    file('长文档.txt', '安全培训包括应急演练。'.repeat(2400)), file('手动排除.txt', '演示排除')]);
  await expect(button('开始建立索引')).toBeEnabled({ timeout: 30000 });
  await expect(page.locator('.lk-skipped')).toContainText('跳过 2 个文件');
  await page.locator('.lk-job summary').click();
  page.once('dialog', dialog => dialog.accept()); await click('跳过 手动排除.txt');
  await expect(page.locator('.lk-skipped')).toContainText('跳过 3 个文件');
  await expect(page.locator('.lk-file')).toHaveCount(0);
  const chunkCount = Number((await page.locator('.lk-job progress').getAttribute('max')));
  expect(chunkCount).toBeGreaterThan(37);
  console.log('Planned passages:', chunkCount);
  checks.push('preflight, duplicate, invalid and omitted file');
  await click('开始建立索引');
  await expect(page.locator('.lk-job')).toContainText('已保存 32 /', { timeout: 90000 });
  await expect(page.locator('.lk-file')).toHaveCount(5);
  await restartLocked();
  await expect(page.locator('.lk-job')).toContainText('已保存 32 /');
  await expect(page.locator('.lk-skipped')).toContainText('跳过 3 个文件');
  await click('启用模型并继续导入'); await status('本次导入 6 份');
  await expect(page.locator('.lk-file')).toHaveCount(6);
  await checkSearch(); checks.push('process restart after 5 documents + 32 passages, unlock and resume');
  await click('关闭本地模型'); await click('自定义兼容 ONNX 模型');
  await page.getByLabel(/检索问题前缀/).fill('review: ');
  await click('启用模型 / 按配置重建');
  await expect(page.locator('.lk-job')).toContainText('已保存 32 /', { timeout: 90000 });
  await click('取消并关闭模型');
  await restartLocked();
  await expect(page.locator('.lk-job')).toContainText('已保存 32 /');
  await click('启用原模型检索'); await status('模型已就绪'); await checkSearch();
  await click('启用模型并继续重建'); await status('重建完成'); await checkSearch();
  await expect(page.locator('.lk-job')).toHaveCount(0);
  await expect(page.locator('.lk-file')).toHaveCount(6);
  await click('关闭本地模型'); await click('自定义兼容 ONNX 模型');
  await expect(page.getByLabel(/检索问题前缀/)).toHaveValue('review: ');
  checks.push('paused encrypted rebuild, old search, atomic switch and new search');
  expect(failures).toEqual([]); console.log(JSON.stringify({ native, checks, failures }));
} catch (error) {
  console.error({ native, checks, failures, status: await page?.locator('.lk-status, .lk-error').allTextContents().catch(() => []) });
  throw error;
} finally {
  await close();
  const resolved = await realpath(profile);
  if (resolved === profile && path.dirname(resolved) === temp && /^geiit-local-recovery-[a-zA-Z0-9]+$/.test(path.basename(resolved))) {
    await rm(resolved, { recursive: true, maxRetries: 10, retryDelay: 250 });
  }
}
