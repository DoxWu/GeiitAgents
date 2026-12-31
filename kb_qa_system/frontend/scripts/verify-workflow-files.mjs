// Production UI smoke test. Only synthetic data, disposable browser profiles
// and a loopback preview or the development WebView2 executable.
import { chromium, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

const native = process.argv.includes('--native');
const probe = createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const base = 'http://127.0.0.1:' + port;
let app, browser, page, profile;
const errors = [], checks = [];
try {
  let context;
  if (native) {
    profile = await mkdtemp(path.join(tmpdir(), 'geiit-flow-qa-'));
    app = spawn(path.resolve('src-tauri/target-dev/release/geiit-workbench.exe'), [], { windowsHide: true, stdio: 'ignore', env: {
      ...process.env, WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-address=127.0.0.1 --remote-debugging-port=' + port,
    } });
    await expect.poll(async () => {
      try { browser = await chromium.connectOverCDP(base, { timeout: 600 }); return true; } catch { return false; }
    }, { timeout: 25000 }).toBe(true);
    context = browser.contexts()[0]; page = context.pages()[0] ?? await context.waitForEvent('page');
  } else {
    app = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--configLoader', 'runner', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { windowsHide: true, stdio: 'ignore' });
    await expect.poll(async () => { try { return (await fetch(base)).ok; } catch { return false; } }, { timeout: 15000 }).toBe(true);
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 850 } });
    page = await context.newPage();
  }
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/v1/')) return route.fulfill({ json: [] });
    if (['https:', 'http:'].includes(url.protocol) && !['tauri.localhost', '127.0.0.1', 'ipc.localhost', 'geiit-preview.localhost'].includes(url.hostname)) return route.abort();
    return route.continue();
  });
  await context.routeWebSocket('**/ws/notifications', () => {});
  if (native) await page.reload(); else await page.goto(base + '/workbench');
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const click = name => button(name).click();
  const password = 'synthetic-test-vault';
  await field('解锁口令').fill(password); await field('确认口令').fill(password); await click('创建');
  if (process.argv.includes('--sheets')) {
    await (await import('./sheets-qa.mjs')).trialSheets(page, password, native, checks);
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ native, checks, errors }));
  } else if (process.argv.includes('--references')) {
    await (await import('./references-qa.mjs')).trialReferences(page, password, native, checks);
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ native, checks, errors }));
  } else if (process.argv.includes('--web-assets')) {
    await (await import('./web-assets-qa.mjs')).trialWebAssets(page, password, native, checks);
    expect(errors).toEqual([]);
    console.log(JSON.stringify({ native, checks, errors }));
  } else {
  await tab('任务'); await tab('长任务');
  await field('工作流名称').fill('合成月报验收');
  await click('添加整理 Markdown');
  await page.getByRole('region', { name: '步骤配置' }).locator('textarea').first().fill('# 季度概况\n\n月度交付验收正文');
  for (const title of ['生成图表', '组装演示', '导出文件']) await click('添加' + title);
  for (const [from, to] of [[1, 3], [2, 3], [3, 4]]) {
    await field('前置步骤').selectOption({ index: from }); await field('后续步骤').selectOption({ index: to });
    await click('连接步骤');
  }
  await field('工作流 CSV').fill('月份,销售额\n一月,12\n二月,21');
  await click('保存工作流'); await click('手动运行工作流');
  await expect(button('下载 PPTX')).toBeVisible({ timeout: 15000 });
  checks.push('workflow render');
  await click('锁定本机密钥库'); await field('解锁口令').waitFor();
  await page.reload(); await field('解锁口令').fill(password); await click('解锁');
  await tab('任务'); await tab('长任务'); await tab('运行中心');
  await expect(button('下载 PPTX')).toBeVisible();
  const stored = await readVaultCiphertext(page);
  expect(JSON.parse(stored).version).toBe(2); expect(stored).not.toContain('合成月报验收');
  const fixture = await readFixtureSnapshot(page, password, stored);
  expect(fixture.taskRuns[0].status).toBe('succeeded');
  expect(fixture.artifacts.some(item => item.kind === 'svg')).toBe(true);
  checks.push('v2 lock and reload');
  await click('存为演示草稿');
  await expect(page.getByText(/已保存 2 页/)).toBeVisible(); checks.push('reopen presentation draft');
  const [download] = await Promise.all([page.waitForEvent('download'), click('下载 PPTX')]);
  const bytes = await readFile(await download.path());
  const archive = await JSZip.loadAsync(bytes);
  expect(await archive.file('ppt/slides/slide1.xml').async('string')).toContain('月度交付验收正文');
  expect(await archive.file('ppt/slides/slide2.xml').async('string')).toContain('<p:pic>');
  expect(archive.file(/^ppt\/media\/.+png$/).length).toBeGreaterThan(0);
  checks.push('PPTX text and chart');
  await click('文件整理');
  await field('选择待整理文件').setInputFiles(Array.from({ length: 501 }, (_, i) => ({ name: 'sample-' + i + '.txt', mimeType: 'text/plain', buffer: Buffer.from('test') })));
  await click('生成变更清单'); await expect(button('待授权 501')).toBeVisible();
  await click('清单下一页'); await expect(page.getByText('sample-50.txt', { exact: true })).toBeVisible();
  await expect(button('应用可整理项目')).toBeDisabled(); checks.push('read-only large preview');
  if (native && process.argv.includes('--stdio')) {
    await (await import('./stdio-qa.mjs')).trialStdio(page, password);
    const saved = await readFixtureSnapshot(page, password, await readVaultCiphertext(page));
    expect(saved.editorProjects.some(row => row.kind === 'chart' && JSON.parse(row.content).csv.includes('"sample-one","37"'))).toBe(true);
    expect(saved.capabilities[0].localArgs).toEqual(['fixture-rebound']);
    expect(saved.capabilities[0].localRebindRequired).toBeUndefined();
    checks.push('stdio discovery, approval, typed call, saved chart draft and encrypted rebind');
  }
  if (process.argv.includes('--input-files')) {
    await (await import('./workflow-inputs-qa.mjs')).trialInputs(page, password);
    checks.push('private workflow inputs, encrypted reload and PPTX / XLSX / PNG downloads');
  }
  if (process.argv.includes('--office-resume')) {
    await (await import('./office-resume-qa.mjs')).trialOfficeResume(page, password);
    checks.push('resume interrupted office work, private revision and duplicate prevention');
  }
  if (process.argv.includes('--reminder-links')) {
    await (await import('./reminder-links-qa.mjs')).trialReminderLinks(page, password);
    checks.push('local links, offline draft, lost create response, encrypted reopen and isolated server scheduling');
  }
  if (process.argv.includes('--templates')) {
    await (await import('./office-templates-qa.mjs')).trialTemplates(page, password);
    checks.push('Office template downloads, fill, encrypted reopen and package round trips');
    await (await import('./office-templates-qa.mjs')).trialProof(page, password);
    checks.push('local field proposals and corrected chart to Word draft');
  }
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ native, checks, bytes: bytes.length, errors }));
  }
} catch (error) {
  console.error({ checks, errors, page: await page?.locator('body').innerText({ timeout: 1000 }).catch(() => '') });
  throw error;
} finally {
  await browser?.close().catch(() => {});
  if (app?.exitCode === null) {
    const done = new Promise(resolve => app.once('exit', resolve));
    app.kill(); await done;
  }
  if (profile && path.dirname(profile) === path.resolve(tmpdir()) && path.basename(profile).startsWith('geiit-flow-qa-'))
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
}
