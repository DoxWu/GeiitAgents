// Isolated WebView2 or production browser build with a synthetic loopback provider.
import { createServer as httpServer } from 'node:http';
import { largeGeneratedPng } from './image-fixtures.mjs';
import { setVaultWriteFailure } from './vault-qa.mjs';
import { chromium, expect as baseExpect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';

const expect = baseExpect.configure({ timeout: 20000 });
const source = largeGeneratedPng(1024, 1024), tiny = largeGeneratedPng(16, 16);
const output = [largeGeneratedPng(128, 96), largeGeneratedPng(280, 140), source];
const requests = [], downloads = [], errors = [], checks = [], vision = [], chat = [];
let releaseImage;
const model = httpServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method === 'GET') {
    downloads.push({ path: req.url.split('?')[0], credentials: !!req.headers.authorization || !!req.headers.cookie });
    if (req.url === '/gone') return res.writeHead(410).end();
    if (req.url === '/redirect') return res.writeHead(302, { Location: '/second.png' }).end();
    if (req.url.startsWith('/second.png')) return res.writeHead(200, { 'Content-Type': 'image/png' }).end(output[1]);
    return res.writeHead(404).end();
  }
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = Buffer.concat(parts);
    const form = req.url.endsWith('/edits')
      ? await new Response(body, { headers: { 'Content-Type': req.headers['content-type'] } }).formData() : null;
    const refs = form ? [...form.getAll('image'), ...form.getAll('image[]')] : [];
    const data = form ? Object.fromEntries(form) : JSON.parse(body);
    if (req.url.endsWith('/chat/completions')) {
      const content = data.messages.at(-1).content;
      if (content === 'plain message') {
        chat.push(content);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = { choices: [{ delta: { content: 'plain message accepted' }, finish_reason: 'stop' }] };
        return res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
      }
      const input = JSON.parse(typeof content === 'string' ? content : content[0].text);
      const spec = JSON.parse(input.source.content);
      vision.push({ sent: input.images.map(i => i.sentForVision),
        images: typeof content === 'string' ? [] : content.slice(1).map(part => part.image_url.url), pages: spec.slides.length });
      const text = JSON.stringify(Object.fromEntries(spec.targets.map((item, i) => [item.key, '页内合成文字 ' + (i + 1)])));
      if (data.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunk = { choices: [{ delta: { content: text }, finish_reason: 'stop' }] };
        return res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
    }
    const images = await Promise.all(refs.map(async file => Buffer.from(await file.arrayBuffer())));
    requests.push({ path: req.url, size: data.size, images, prompt: data.prompt });
    res.setHeader('Content-Type', 'application/json');
    if (data.prompt?.includes('PENDING')) return res.writeHead(202).end(JSON.stringify({ status: 'queued', id: 'not-for-display' }));
    if (data.prompt?.includes('DELAY')) await new Promise(resolve => { releaseImage = resolve; });
    const generation = requests.length;
    return res.end(JSON.stringify({ data: [
      { b64_json: 'invalid' }, { b64_json: output[0].toString('base64') },
      { url: '/gone' }, { url: generation === 1 ? '/second.png?s=' + 'a'.repeat(4096) : '/redirect' },
      { b64_json: output[2].toString('base64') },
    ] }));
  } catch (e) { errors.push(e.message); res.writeHead(500).end(); }
});
await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
const endpoint = 'http://127.0.0.1:' + model.address().port + '/v1';
const native = process.argv.includes('--native');
const probe = createServer();
await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve));
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const base = 'http://127.0.0.1:' + port;
let app, browser, page;
let profile;
try {
  let context;
  if (native) {
    profile = await mkdtemp(path.join(tmpdir(), 'geiit-images-qa-'));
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
  page.setDefaultTimeout(20000);
  page.on('pageerror', e => errors.push(e.message));
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/v1/')) return route.fulfill({ json: [] });
    if (['https:', 'http:'].includes(url.protocol) && !['tauri.localhost', '127.0.0.1', 'ipc.localhost'].includes(url.hostname)) return route.abort();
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
  await click('模型连接');
  await field('调用方式').selectOption('local');
  await field('连接名称').fill('回环生图');
  await page.getByLabel('API Base URL').fill(endpoint);
  await field('API Key').fill('synthetic-image-fixture');
  await field('模型名称').fill('synthetic-vision');
  await field('生图模型（可选）').fill('images-batch');
  await click('保存连接');
  await expect(page.getByText('连接已加密保存到本机。')).toBeVisible();
  await button('新对话').first().click();
  await field('选择图片附件').setInputFiles({ name: 'first-chat.png', mimeType: 'image/png', buffer: source });
  await expect(page.locator('summary').filter({ hasText: '视觉输入' })).toContainText('本机缩放副本');
  await button('新对话').first().click();
  await expect(page.getByText('first-chat.png', { exact: true })).toHaveCount(0);
  await field('消息').fill('plain message'); await click('发送');
  await expect(page.getByText('模型已结束生成', { exact: true })).toBeVisible();
  await expect(page.getByRole('article', { name: '流式回答' })).toHaveCount(0);
  await expect(page.getByText('plain message accepted', { exact: true })).toBeVisible();
  expect(chat).toHaveLength(1);
  checks.push('changing chat clears the file and the next text-only message sends normally');
  await tab('任务'); await tab('图片生成');
  const studio = page.getByRole('region', { name: '图片生成工作室' });
  const gallery = name => studio.getByRole('region', { name, exact: true });
  const first = await field('图片任务').inputValue();
  const start = () => click('生成图片并放入设计');
  const expand = async () => {
    if (!await button('生成图片并放入设计').isVisible()) await studio.getByText('由模型生成图片', { exact: true }).click();
  };
  const choose = (where, i) => where.getByRole('button', { name: '查看第 ' + i + ' 张' }).click();
  const save = async (where, name) => {
    const [download] = await Promise.all([page.waitForEvent('download'), where.getByRole('button', { name, exact: true }).click()]);
    return readFile(await download.path());
  };
  await field('图片任务名称').fill('多结果 A');
  await field('图片比例').selectOption('3840x2160');
  await field('图片提示词').fill('DELAY first batch');
  await field('参考图片').setInputFiles([{ name: 'source.png', mimeType: 'image/png', buffer: source }, { name: 'tiny.png', mimeType: 'image/png', buffer: tiny }]);
  await expand();
  const details = studio.locator('details').filter({ has: page.locator('summary').filter({ hasText: '生图参考图' }) }).last();
  await expect(details).toContainText('1024 × 1024 · WEBP');
  await expect(details).toContainText('16 × 16 · PNG');
  await start();
  await expect.poll(() => !!releaseImage).toBe(true);
  expect(requests[0].path).toBe('/v1/images/edits');
  expect(requests[0].size).toBe('3840x2160');
  const [resized, small] = requests[0].images;
  expect(resized.length).toBeLessThanOrEqual(1_500_000);
  expect(small.equals(tiny)).toBe(true);
  const displayed = await details.locator('img').evaluateAll(imgs => imgs.map(img => img.src.split(',')[1]));
  expect(source.equals(Buffer.from(displayed[0], 'base64'))).toBe(true);
  expect(resized.equals(Buffer.from(displayed[1], 'base64'))).toBe(true);
  checks.push('4K multipart: large preview matches transmitted copy, small original passes through');
  await click('新建图片任务');
  await field('图片任务名称').fill('独立 B');
  await field('图片提示词').fill('B was edited');
  releaseImage();
  await expect(field('图片任务').locator('option').filter({ hasText: '多结果 A' })).not.toContainText('生成中');
  await expect(gallery('本次结果')).toHaveCount(0);
  await field('图片任务').selectOption(first);
  await expect(gallery('本次结果')).toContainText('1 / 3');
  expect(downloads.some(d => d.credentials)).toBe(false);
  checks.push('A survives switch to B, mixed data, expired and long URLs, no credentials on download');
  await expand();
  await field('图片提示词').fill('DELAY second batch');
  releaseImage = undefined;
  await start();
  await expect.poll(() => !!releaseImage).toBe(true);
  await setVaultWriteFailure(page, true);
  releaseImage();
  const count = native ? 3 : 2; // Browser downloads deliberately refuse redirects.
  const waiting = gallery('待保存结果');
  await expect(waiting).toContainText('1 / ' + count);
  await expect(button('请先处理待保存结果')).toBeDisabled();
  await choose(waiting, count);
  expect((await save(waiting, '下载图片 ' + count)).equals(source)).toBe(true);
  await setVaultWriteFailure(page, false);
  await click('重试保存（不再生图）');
  await expect(waiting).toHaveCount(0);
  await expect(gallery('本次结果')).toContainText('1 / ' + count);
  expect(requests).toHaveLength(2);
  checks.push('simulated IndexedDB quota: originals downloadable, local retry, no second POST');
  await page.reload();
  await field('解锁口令').fill(password); await click('解锁');
  await tab('任务'); await tab('图片生成');
  await expect(field('图片任务')).toHaveValue(first);
  await expect(gallery('本次结果')).toContainText('1 / ' + count);
  await studio.locator('summary').filter({ hasText: '历史版本' }).click();
  await studio.locator('summary').filter({ hasText: '历史 1 ·' }).click();
  const old = gallery('历史 1');
  await expect(old).toContainText('1 / 3');
  for (let i = 1; i <= 3; i++) {
    await choose(old, i);
    expect((await save(old, '下载此版 ' + i)).equals(output[i - 1])).toBe(true);
  }
  const bundle = await JSZip.loadAsync(await save(old, '整批下载 ZIP'));
  expect(Object.keys(bundle.files)).toHaveLength(3);
  for (const [i, file] of Object.entries(bundle.files).sort().entries()) expect((await file[1].async('nodebuffer')).equals(output[i])).toBe(true);
  checks.push('encrypted reload and versioned gallery: three matching downloads plus exact ZIP including 3 MiB original');
  await expand();
  await studio.locator('summary').filter({ hasText: '近期出图记录' }).click();
  await expect(studio.getByText(/收到图 2：.*280 × 140/).first()).toBeVisible();
  if (!native) {
    for (const width of [1280, 390]) for (const dark of [false, true]) {
      await page.setViewportSize({ width, height: 850 });
      await page.evaluate(flag => document.documentElement.classList.toggle('dark', flag), dark);
      expect(await studio.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1280, height: 850 });
    checks.push('narrow and wide layouts, dark and light');
  }
  await field('图片提示词').fill('PENDING');
  await start();
  await expect(studio.getByText(/供应商已受理异步任务/)).toBeVisible();
  expect(await studio.innerText()).not.toContain('not-for-display');
  expect(requests).toHaveLength(3);
  checks.push('async acceptance without repeat generation or provider details');
  await tab('文档生成');
  await click('新建文档任务'); await field('输出文件类型').selectOption('pptx');
  const ppt = page.getByRole('region', { name: 'PPT 页面设计器' });
  const fourth = largeGeneratedPng(1152, 1024);
  const originals = [source, output[0], tiny, fourth];
  for (let i = 0; i < 4; i++) {
    if (i === 1) await ppt.getByRole('list', { name: 'PPT 页面列表' }).getByRole('button').nth(i).click();
    if (i > 1) await click('添加页面');
    await field('页面版式').selectOption('split');
    await field('内容主题').fill('主题 ' + (i + 1));
    if (i < 2) {
      const library = ppt.locator('summary').filter({ hasText: '从本机图片工作室选图' });
      if (!await library.evaluate(node => node.parentElement.open)) await library.click();
      await ppt.getByTitle(i ? '多结果 A · 图 1' : '多结果 A · 历史 1 · 图 3', { exact: true }).click();
    } else await field('选择本页图片').setInputFiles({ name: 'slide-' + i + '.png', mimeType: 'image/png', buffer: originals[i] });
    await expect(ppt.getByRole('button', { name: '移除图片', exact: true })).toBeVisible();
  }
  const scope = ppt.locator('details').filter({ has: page.locator('summary').filter({ hasText: '视觉输入' }) });
  await expect(scope).toContainText('另 1 张不发送图片内容');
  await field('仅填写当前页').check();
  await expect(scope).toContainText('第 4 页');
  await ppt.getByRole('checkbox', { name: /仅发送文字/ }).check();
  await expect(ppt.getByText(/仅文字 · 不发送图片内容/)).toBeVisible();
  await ppt.getByRole('checkbox', { name: /仅发送文字/ }).uncheck();
  await field('仅填写当前页').uncheck();
  await expect(scope).toContainText('另 1 张不发送图片内容');
  const copies = await scope.locator('li').evaluateAll(list => list.map(el => [...el.querySelectorAll('img')].at(-1).src));
  await click('生成页面文字');
  await expect(ppt.getByText(/页面内容已生成并填入设计稿/)).toBeVisible();
  expect(vision).toHaveLength(1);
  expect(vision[0].pages).toBe(4);
  expect(vision[0].sent).toEqual([true, true, true, false]);
  expect(vision[0].images.every((src, i) => src === copies[i])).toBe(true);
  expect(vision[0].images).toHaveLength(3);
  const deck = await JSZip.loadAsync(await save(ppt, '生成并下载 PPTX'));
  const media = await Promise.all(deck.file(/^ppt\/media\/.+/).map(file => file.async('nodebuffer')));
  for (const buffer of originals) expect(media.some(image => image.equals(buffer))).toBe(true);
  expect(await deck.file('ppt/slides/slide4.xml').async('string')).toContain('页内合成文字 4');
  checks.push('PPTX: library and upload, scope, exact first three input copies, model text and four byte-identical originals');
  expect(downloads.some(d => d.credentials)).toBe(false);
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ native, checks, posts: requests.length, refs: [source.length, resized.length], errors }));
} catch (error) {
  console.error({ checks, errors, body: (await page?.locator('body').innerText({ timeout: 1000 }).catch(() => ''))?.slice(-1200) });
  throw error;
} finally {
  releaseImage?.();
  await browser?.close().catch(() => {});
  if (app?.exitCode === null) app.kill();
  model.closeAllConnections();
  model.close();
  if (profile && path.dirname(profile) === path.resolve(tmpdir()) && path.basename(profile).startsWith('geiit-images-qa-'))
    await rm(profile, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 });
}
