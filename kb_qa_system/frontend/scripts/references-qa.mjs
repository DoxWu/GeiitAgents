// node scripts/verify-workflow-files.mjs --references [--native]
import { expect as baseExpect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { pdfFixture } from './pdf-fixture.mjs';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

const expect = baseExpect.configure({ timeout: 12000 });
async function wordFile() {
  const zip = new JSZip();
  const paragraphs = ['FIRST_SECTION_IS_PRIVATE', ...Array.from({ length: 3800 }, (_, i) =>
    'Chapter ' + i + ' has local reference data. ' + (i * 271 % 8593)), '唯一的文末答案是清泉。'];
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.map(p => '<w:p><w:r><w:t>' + p + '</w:t></w:r></w:p>').join('') + '</w:body></w:document>');
  return { name: '长文.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    buffer: await zip.generateAsync({ type: 'nodebuffer' }) };
}

async function slides() {
  const zip = new JSZip();
  const ns = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  zip.file('ppt/presentation.xml', '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="' + ns +
    '"><p:sldIdLst><p:sldId id="256" r:id="first"/><p:sldId id="257" r:id="last"/></p:sldIdLst></p:presentation>');
  zip.file('ppt/_rels/presentation.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    ['first', 'last'].map((id, i) => '<Relationship Id="' + id + '" Type="' + ns + '/slide" Target="slides/slide' + (2 - i) + '.xml"/>').join('') + '</Relationships>');
  for (const [i, text] of ['LAST_SLIDE', 'FIRST_SLIDE'].entries()) {
    zip.file('ppt/slides/slide' + (1 + i) + '.xml', '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>' + text + '</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>');
  }
  return { name: '顺序.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buffer: await zip.generateAsync({ type: 'nodebuffer' }) };
}

export async function trialReferences(page, password, native, checks) {
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const field = name => page.getByLabel(name, { exact: true });
  const reopen = async () => {
    await click('锁定本机密钥库');
    if (await page.getByRole('tab', { name: '文档', exact: true }).getAttribute('aria-selected') === 'true') {
      await click('解锁资料库');
    }
    await field('解锁口令').waitFor();
    await page.reload(); await field('解锁口令').fill(password); await click('解锁');
    await expect(button('锁定本机密钥库')).toBeEnabled();
  };
  const requests = [];
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/auth/me')) return route.fulfill({ json: { id: 377, username: 'localtest', email: 'test@example.test', is_active: true, user_type: 'regular' } });
    if (path.endsWith('/private-models/account')) return route.fulfill({ json: { available: true, model: 'reader-fixture' } });
    if (!path.endsWith('/private-models/account/complete/stream')) return route.fulfill({ json: [] });
    const body = route.request().postDataJSON();
    requests.push(body);
    const content = '合成回答' + requests.length;
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body:
      [{ type: 'chunk', content }, { type: 'done', model: 'reader-fixture', content, finish_reason: 'stop' }]
        .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') });
  });
  await page.evaluate(() => {
    for (const key of ['kb_account_server', 'kb_auth_server']) localStorage.setItem(key, 'https://reader.example.test/api/v1');
    localStorage.setItem('kb_auth_tokens', JSON.stringify({ access_token: 'fixture-reader', refresh_token: 'fixture' }));
    localStorage.setItem('kb_auth_user', JSON.stringify({ id: 377, username: 'localtest', email: 'test@example.test', is_active: true, user_type: 'regular' }));
  });
  await reopen();
  const open = async file => {
    await field('选择 Markdown 文件').setInputFiles(file);
    await expect(page.getByTitle(file.name, { exact: true })).toBeVisible();
    await expect(button('保存当前材料')).toBeEnabled();
  };
  const library = field('本机资料库');
  const search = field('在当前材料中查找');
  const location = field('阅读位置');
  const keep = page.getByRole('checkbox', { name: /同时加密保存原件/ });
  const pdf = { name: 'guide.pdf', mimeType: 'application/pdf', buffer: pdfFixture(['PRIVATE_FIRST_PAGE keyword', '', 'keyword ANSWER_ON_LAST_PAGE']) };
  const word = await wordFile();
  await tab('文档'); await open(pdf);
  await expect(keep).not.toBeChecked();
  await keep.check(); await click('保存当前材料');
  await expect(page.getByText('文本与原件已加密保存到本机。')).toBeVisible();
  const pdfId = await library.inputValue();
  await search.fill('keyword'); await click('下一个匹配');
  await expect(location).toHaveValue('2');
  await expect(page.locator('mark')).toHaveText('keyword');
  await click('上一个匹配'); await expect(location).toHaveValue('0');
  await open(word); await expect(keep).not.toBeChecked();
  await click('保存当前材料'); await expect(page.getByText('材料已加密保存到本机资料库。')).toBeVisible();
  const wordId = await library.inputValue();
  await expect(button('下载原件')).toHaveCount(0);
  await open(await slides()); await search.fill('LAST_SLIDE');
  await expect(location).toHaveValue('1'); await expect(location.locator('option:checked')).toContainText('幻灯片 2');
  await expect(page.locator('mark')).toHaveText('LAST_SLIDE');
  expect(requests).toHaveLength(0);
  checks.push('PDF pages and empty page, PPTX order, long DOCX, optional original');
  await reopen();
  const raw = await readVaultCiphertext(page);
  expect(JSON.stringify(raw)).not.toContain('FIRST_SECTION_IS_PRIVATE');
  expect(JSON.stringify(raw)).not.toContain(pdf.buffer.toString('base64'));
  const snapshot = await readFixtureSnapshot(page, password, raw);
  expect(snapshot.referenceDocuments).toHaveLength(2);
  const saved = snapshot.referenceDocuments.find(d => d.id === pdfId);
  expect(saved.location.starts).toHaveLength(3);
  expect(saved.original).toBe(pdf.buffer.toString('base64'));
  expect(snapshot.referenceDocuments.find(d => d.id === wordId).original).toBeUndefined();
  await tab('文档');
  await library.selectOption(wordId); await click('载入所选材料');
  await search.fill('文末答案');
  await expect(page.locator('mark')).toHaveText('文末答案');
  await expect(page.getByText(/第 37\d+–3802 段 · 字符/)).toBeVisible();
  await library.selectOption(pdfId); await click('载入所选材料');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), click('下载原件')]);
  expect(download.suggestedFilename()).toBe(pdf.name);
  expect((await readFile(await download.path())).equals(pdf.buffer)).toBe(true);
  checks.push('encrypted reopen, end match, exact original bytes');
  await search.fill('ANSWER_ON_LAST_PAGE');
  await click('在对话中引用片段');
  const attachment = page.getByRole('checkbox', { name: /将 guide.pdf 的所选片段/ });
  await expect(attachment).not.toBeChecked();
  await expect(page.getByText(/待引用 · 第 3 页/)).toBeVisible();
  await attachment.check(); await tab('文档'); await tab('对话'); await expect(attachment).not.toBeChecked();
  await field('消息').fill('不附加资料'); await click('发送');
  await expect(page.getByText('合成回答1', { exact: true })).toBeVisible();
  expect(requests[0].messages.at(-1).content).toBe('不附加资料');
  await attachment.check();
  await field('消息').fill('依据片段回答'); await click('发送');
  await expect(page.getByText('合成回答2', { exact: true })).toBeVisible();
  await expect(attachment).not.toBeChecked();
  expect(requests[1].messages.at(-1).content).toContain('guide.pdf · 第 3 页');
  expect(requests[1].messages.at(-1).content).toContain('ANSWER_ON_LAST_PAGE');
  expect(JSON.stringify(requests)).not.toContain('PRIVATE_FIRST_PAGE');
  expect(JSON.stringify(requests)).not.toContain(pdf.buffer.toString('base64'));
  checks.push('no automatic attachment, single-send consent, only cited page submitted');
  await tab('任务'); await tab('文档生成');
  const task = page.getByRole('region', { name: '文档任务', exact: true });
  const taskLibrary = task.getByLabel('本机资料库', { exact: true });
  const material = task.getByLabel('参考材料（可选）', { exact: true });
  await task.getByLabel('文档标题', { exact: true }).fill('合成记录');
  await task.getByLabel('生成要求', { exact: true }).fill('仅整理选段');
  await task.getByLabel('文档生成模型').selectOption({ label: '账号云端模型 · reader-fixture' });
  const consent = task.getByRole('checkbox', { name: /我允许本次/ });
  await consent.check();
  await task.getByLabel('选择任务参考文件').setInputFiles(word);
  await expect(task.getByRole('button', { name: '取消选材' })).toBeVisible();
  await expect(consent).not.toBeChecked(); await expect(consent).toBeDisabled();
  await expect(material).toHaveValue('');
  await task.getByLabel('在当前材料中查找').fill('清泉');
  await task.getByRole('button', { name: '将片段用于任务' }).click();
  expect(await material.inputValue()).toContain('唯一的文末答案是清泉。');
  expect(await material.inputValue()).not.toContain('FIRST_SECTION_IS_PRIVATE');
  await consent.check(); await taskLibrary.selectOption(wordId);
  await task.getByRole('button', { name: '浏览并选段' }).click();
  await expect(consent).not.toBeChecked();
  await task.getByRole('button', { name: '取消选材' }).click();
  await task.locator('summary').filter({ hasText: '搜索本机文本快照' }).click();
  await task.getByLabel('搜索资料库正文').fill('ANSWER_ON_LAST_PAGE');
  await task.getByRole('button', { name: '加入整页' }).click();
  await task.getByLabel('搜索资料库正文').fill('清泉');
  await task.getByRole('button', { name: '加入片段' }).click();
  await task.getByRole('button', { name: /载入 2 份引用/ }).click();
  const combined = await material.inputValue();
  expect(combined).toContain('guide.pdf · 第 3 页');
  expect(combined).toContain('清泉');
  expect(combined).not.toContain('PRIVATE_FIRST_PAGE');
  expect(combined).not.toContain('FIRST_SECTION_IS_PRIVATE');
  await consent.check(); await task.getByRole('button', { name: '开始生成' }).click();
  await expect.poll(() => requests.length).toBe(3);
  expect(JSON.parse(requests[2].messages.at(-1).content).source.content).toBe(combined);
  await expect(task.getByRole('button', { name: '复用输入新建' })).toBeVisible();
  checks.push('long task input, consent reset, multi-source citations and exact request');
  await tab('文档'); await library.selectOption(pdfId);
  await open({ name: 'guide.pdf', mimeType: 'application/pdf', buffer: pdfFixture('REPLACED_TEXT') });
  await expect(keep).not.toBeChecked();
  page.once('dialog', dialog => dialog.accept());
  await click('更新所选快照'); await expect(page.getByText('已更新本机快照。')).toBeVisible();
  await expect(button('下载原件')).toHaveCount(0);
  await reopen();
  const updated = await readFixtureSnapshot(page, password, await readVaultCiphertext(page));
  const replacement = updated.referenceDocuments.find(d => d.id === pdfId);
  expect(replacement.createdAt).toBe(saved.createdAt); expect(replacement.updatedAt).not.toBe(saved.updatedAt);
  expect(replacement.content).toContain('REPLACED_TEXT'); expect(replacement.original).toBeUndefined();
  expect(updated.taskRuns[0].sourceContent).toBe(combined);
  expect(JSON.stringify(updated.editorProjects)).not.toContain('FIRST_SECTION_IS_PRIVATE');
  expect(requests).toHaveLength(3);
  checks.push('replace reference and remove original without changing prior tasks');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    await tab('文档'); await library.selectOption(wordId); await click('载入所选材料');
    await search.fill('清泉');
    await expect(page.locator('mark')).toBeVisible();
    const bounds = await page.locator('mark').boundingBox();
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    checks.push('390px reader and end match');
  }
}
