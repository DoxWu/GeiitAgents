// Run against the packaged or browser build with verify-workflow-files.mjs --templates.
import { expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

export async function trialTemplates(page, password) {
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const download = async name => {
    const [file] = await Promise.all([page.waitForEvent('download', { timeout: 16000 }), click(name)]);
    return readFile(await file.path());
  };
  await tab('任务'); await tab('文档生成');
  for (const ext of ['docx','pptx','xlsx']) {
    console.log('Testing', ext);
    await click('新建文档任务'); await field('输出文件类型').selectOption(ext); await click('填写已有模板');
    const sample = await download('下载示例模板');
    const title = '模板验收-' + ext;
    await field('选择本机模板').setInputFiles({ name: title + '.' + ext, mimeType: 'application/octet-stream', buffer: sample });
    await expect(field('模板任务名称')).toHaveValue(title);
    const deliver = '导出 ' + ext.toUpperCase() + ' 副本';
    await field('填写：项目名称').fill('合成样本零一'); await expect(button(deliver)).toBeDisabled();
    if (ext === 'xlsx') {
      await field('填写：编号').fill('00107'); await field('填写：金额').fill('=1+1');
      await expect(button(deliver)).toBeDisabled(); await field('填写：金额').fill('23.5');
      await field('填写：交付日期').fill('2025-02-29'); await expect(button(deliver)).toBeDisabled();
      await field('填写：交付日期').fill('2024-02-29 12:00');
    } else {
      await field('填写：负责人').fill('甲'); await field('填写：进展').fill('复核通过'); await field('填写：下一步').fill('留档');
    }
    if (ext === 'docx') {
      await click('锁定本机密钥库'); await field('解锁口令').waitFor();
      await page.reload(); await field('解锁口令').fill(password); await click('解锁');
      await tab('任务'); await tab('文档生成');
      const stored = await readVaultCiphertext(page); expect(stored).not.toContain('合成样本零一');
      const data = await readFixtureSnapshot(page, password, stored);
      expect(data.editorProjects.find(p => p.title === title).template.source).toEqual(sample.toString('base64'));
      await page.locator('summary').filter({ hasText: '模板任务' }).click(); await page.getByText(title, { exact: true }).click();
      await expect(field('填写：项目名称')).toHaveValue('合成样本零一');
    }
    const zip = await JSZip.loadAsync(await download(deliver));
    const paths = zip.file(/^(?:word\/document|ppt\/slides\/slide\d+|xl\/worksheets\/sheet\d+)\.xml$/);
    const text = (await Promise.all(paths.map(p => p.async('text')))).join('');
    expect(text).toContain('合成样本零一'); expect(text).not.toContain('{{');
    if (ext === 'xlsx') { expect(text).toContain('00107'); expect(text).toContain('<v>23.5</v>'); expect(text).toContain('<v>45351.5</v>'); }
    else expect(text).toContain('复核通过');
  }
}

// Exercise the actual model clients with a disposable local provider. No account
// or external API is used. Inspect only this test's synthetic outgoing content.
export async function trialProof(page, password) {
  const calls = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()); calls.push(body);
    const content = JSON.stringify(body.stream ? { 负责人: '待确认的负责人' } : { title: '本机校对', chartType: 'bar', unit: '元',
      categoryColumn: 0, valueColumns: [1], csv: '月份,金额\n一月,"¥1,200"\n二月,', readings: [{ row: 0, column: 1, source: 'estimate' }] });
    if (body.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const text = name => page.getByText(name, { exact: true });
  try {
    await click('模型连接'); await field('连接名称').fill('校对测试');
    await field('调用方式').selectOption('local');
    await field('API Base URL').fill('http://127.0.0.1:' + server.address().port + '/v1');
    await field('模型名称').fill('synthetic-proof'); await click('保存连接');
    await expect(page.getByText(/连接已加密保存/)).toBeVisible();
    await tab('任务'); await tab('文档生成');
    await page.locator('summary').filter({ hasText: '模板任务' }).click(); await text('模板验收-docx').click();
    await field('填写：负责人').fill(''); await page.locator('summary').filter({ hasText: '让模型补填' }).click();
    await field('填充要求与参考资料').fill('仅补充负责人'); await click('生成补填建议');
    await expect(button('采纳')).toBeVisible(); await expect(field('填写：负责人')).toHaveValue('');
    expect(JSON.parse(calls[0].messages[1].content)).toEqual({ instructions: '仅补充负责人', fields: [{ name: '负责人', type: 'text' }] });
    expect(JSON.stringify(calls[0])).not.toContain('合成样本零一');
    await click('采纳'); await expect(field('填写：负责人')).toHaveValue('待确认的负责人');
    await tab('图表工具'); await text('从图表图片生成').click();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
    await field('选择图表图片文件').setInputFiles({ name: 'chart.png', mimeType: 'image/png', buffer: png });
    await click('识别并生成图表草稿'); await expect(button('确认校对并载入')).toBeDisabled();
    await click('使用 1200'); await field('校对第2行：金额').fill('80');
    await expect(text('校对合计：金额 1280元')).toBeVisible();
    await click('确认校对并载入'); await click('保存图表任务'); await click('转为图文草稿');
    await expect(page.getByText(/已在「文档生成/)).toBeVisible();
    const data = await readFixtureSnapshot(page, password, await readVaultCiphertext(page));
    const doc = data.editorProjects.find(p => p.kind === 'document' && p.title === '本机校对 · 图表报告');
    expect(JSON.parse(doc.content)).toMatchObject({ sourceContent: '月份,金额\n一月,1200\n二月,80', textOnly: true });
    expect(doc.images[0].mimeType).toBe('image/png'); expect(calls).toHaveLength(2);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
