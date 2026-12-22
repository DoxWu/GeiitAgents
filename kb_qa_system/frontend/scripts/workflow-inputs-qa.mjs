import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

export async function trialInputs(page, password) {
  const field = name => page.getByLabel(name, { exact: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const title = '附件交付验收';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await tab('任务'); await tab('长任务'); await tab('流程编排');
  await button('新建工作流').click(); await field('工作流名称').fill(title);
  for (const kind of ['文档输入', '图片输入', '表格输入', '组装演示', '导出文件', '导出文件', '导出文件']) await button('添加' + kind).click();
  for (const [from, to] of [[1, 4], [2, 4], [4, 5], [3, 6], [2, 7]]) {
    await field('前置步骤').selectOption({ index: from }); await field('后续步骤').selectOption({ index: to });
    await button('连接步骤').click();
  }
  await button('保存工作流').click();
  await expect(button('手动运行工作流')).toBeDisabled();
  await field('选择文件 · 文档输入').setInputFiles({ name: 'report.md', mimeType: 'text/markdown', buffer: Buffer.from('# 复盘\n\n本地附件验收正文') });
  await field('选择文件 · 图片输入').setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await field('选择文件 · 表格输入').setInputFiles({ name: 'stats.csv', mimeType: 'text/csv', buffer: Buffer.from('批次,销量\nB011,333\nB012,42') });
  await expect(page.getByText('本次输入文件 · 3/3', { exact: true })).toBeVisible();
  await expect(page.getByText(/7 个可达步骤 · 预计 0 次模型请求/)).toBeVisible();
  await button('添加触发器').click();
  await expect(page.getByText(/修订 1 · 已启用/)).toBeVisible();
  await button('手动运行工作流').click();
  await expect(button('下载 PNG')).toBeVisible({ timeout: 15000 });
  await field('工作流名称').fill(title + ' v2'); await button('保存工作流').click();
  await expect(page.getByText(/修订 1 · 已暂停/)).toBeVisible();
  await button('移除 文档输入').click();
  await expect(button('用当前修订和输入更新')).toBeDisabled();
  const materials = field('工作台素材 · 文档输入');
  await materials.selectOption({ label: title + ' · report.md v1' });
  await button('用当前修订和输入更新').click();
  await expect(page.getByText(/修订 2 · 已暂停/)).toBeVisible();
  await button('锁定本机密钥库').click(); await field('解锁口令').waitFor();
  await page.reload(); await field('解锁口令').fill(password); await button('解锁').click();
  await tab('任务'); await tab('长任务'); await tab('运行中心');
  const row = page.getByRole('article').filter({ hasText: title });
  await expect(row).toContainText('已完成');
  const raw = await readVaultCiphertext(page);
  expect(raw).not.toContain('本地附件验收正文'); expect(raw).not.toContain(png);
  const snapshot = await readFixtureSnapshot(page, password, raw);
  const task = snapshot.taskRuns.find(t => t.title === title);
  expect(task.workflow.input.files).toHaveLength(3);
  expect(snapshot.workflowSchedules[0]).toMatchObject({ enabled: false, status: 'paused', workflowRevision: 2 });
  expect(snapshot.workflowSchedules[0].input.files).toHaveLength(3);
  expect(JSON.stringify(task.workflow.definition)).not.toContain('fixture.png');
  expect(JSON.stringify(snapshot.toolRuns)).not.toContain(png);
  async function download(format) {
    const [file] = await Promise.all([page.waitForEvent('download'), row.getByRole('button', { name: '下载 ' + format, exact: true }).click()]);
    return readFile(await file.path());
  }
  const deck = await JSZip.loadAsync(await download('PPTX'));
  expect(await deck.file('ppt/slides/slide1.xml').async('text')).toContain('本地附件验收正文');
  expect(await deck.file('ppt/slides/slide2.xml').async('text')).toContain('<p:pic>');
  expect(await deck.file(/^ppt\/media\/.+png$/)[0].async('base64')).toBe(png);
  const sheet = await JSZip.loadAsync(await download('XLSX'));
  const cells = await sheet.file('xl/worksheets/sheet1.xml').async('text');
  expect(cells).toContain('B011'); expect(cells).toContain('333');
  expect((await download('PNG')).toString('base64')).toBe(png);
}
