// Use with verify-workflow-files.mjs --sheets [--native].
// All data is synthetic. Optional EXCEL_QA_PYTHON adds openpyxl verification.
import { expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import JSZip from 'jszip';
import { readVaultCiphertext, readFixtureSnapshot } from './vault-qa.mjs';

const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = 'http://schemas.openxmlformats.org/package/2006/relationships';
const head = '<worksheet xmlns="' + main + '"><sheetData>';
const cell = (ref, text) => '<c r="' + ref + '" t="inlineStr"><is><t>' + text + '</t></is></c>';
const headers = ['编号','日期','数量','单价','金额'];
const labels = row => '<row r="' + row + '">' + headers.map((name, i) => cell('ABCDE'[i] + row, name)).join('') + '</row>';
const filename = '三表采购.xlsx';
async function sample() {
  const zip = new JSZip();
  const names = ['说明', '采购台账', '内部'];
  zip.file('xl/workbook.xml', '<workbook xmlns="' + main + '" xmlns:r="' + office + '"><sheets>' +
    names.map((name,i) => '<sheet name="' + name + '" sheetId="' + (i+1) + '" r:id="s' + i + '"' + (i===2?' state="hidden"':'') + '/>').join('') + '</sheets></workbook>');
  zip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="' + rels + '">' +
    names.map((_,i) => '<Relationship Id="s' + i + '" Target="worksheets/sheet' + (i+1) + '.xml" Type="' + office + '/worksheet"/>').join('')
    + '<Relationship Id="styles" Target="styles.xml" Type="' + office + '/styles"/></Relationships>');
  zip.file('xl/styles.xml', '<styleSheet xmlns="' + main + '"><numFmts count="1"><numFmt numFmtId="164" formatCode="000000"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/></cellXfs></styleSheet>');
  for (const i of [1,3]) zip.file('xl/worksheets/sheet' + i + '.xml', head + labels(1) + '<row r="2">' + cell('A2', 'UNSELECTED_SHEET_' + i) + '</row></sheetData></worksheet>');
  const rows = Array.from({ length: 1000 }, (_, i) => {
    const r = i + 3;
    return `<row r="${r}"><c r="A${r}" s="2"><v>${i + 1}</v></c><c r="B${r}" s="1"><v>45351</v></c><c r="C${r}"><v>${i + 1}</v></c><c r="D${r}"><v>2.5</v></c><c r="E${r}"><f>C${r}*D${r}</f><v>${(i+1)*2.5}</v></c></row>`;
  });
  zip.file('xl/worksheets/sheet2.xml', head + '<row r="1">' + cell('A1', 'PRIVATE_MARKER') + '</row>' + labels(2)
    + rows.join('') + '</sheetData><mergeCells count="1"><mergeCell ref="A1:E1"/></mergeCells></worksheet>');
  return { name: filename, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) };
}

async function verifyNumbers(bytes, expected, rows = 3) {
  const zip = await JSZip.loadAsync(bytes);
  const text = await zip.file('xl/worksheets/sheet1.xml').async('text');
  expect(text).toContain('<f>C2*D2</f>');
  expect(text).toContain('<f>SUM(E2:E' + (rows + 1) + ')</f><v>' + expected + '</v>');
  expect(text).toContain('001000');
  expect(text).not.toContain('PRIVATE_MARKER');
  if (process.env.EXCEL_QA_PYTHON) {
    const result = spawnSync(process.env.EXCEL_QA_PYTHON, ['-c', [
      'from openpyxl import load_workbook', 'from io import BytesIO', 'import sys',
      'raw=sys.stdin.buffer.read()', 'wb=load_workbook(BytesIO(raw))', 'ws=wb.worksheets[0]',
      'assert ws["B2"].value.date().isoformat()=="2024-02-29"', 'assert ws["E2"].value=="=C2*D2"',
      'assert ws["A' + (rows+1) + '"].value=="001000"', 'assert ws.freeze_panes=="B2"',
      'assert ws.auto_filter.ref=="A1:E' + (rows+1) + '"',
      'values=load_workbook(BytesIO(raw), data_only=True).worksheets[0]',
      'assert values["E' + (rows+2) + '"].value==' + expected,
    ].join('\n')], { input: bytes, windowsHide: true });
    if (result.status !== 0) throw new Error('Openpyxl: ' + result.stderr?.toString().slice(-400));
  }
}

export async function trialSheets(page, password, native, checks) {
  const button = name => page.getByRole('button', { name, exact: true });
  const click = name => button(name).click();
  const tab = name => page.getByRole('tab', { name, exact: true }).click();
  const field = name => /^(工作表名称|当前工作表|列类型 |左列|右列)/.test(name)
    ? page.getByLabel(name, { exact: true }).filter({ visible: true }) : page.getByLabel(name, { exact: true });
  const book = await sample();
  const dialog = page.getByRole('dialog', { name: '选择工作表和数据范围' });
  const download = async name => {
    const [item] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), click(name)]);
    return readFile(await item.path());
  };
  async function choose(fieldName, range, policy = 'reject') {
    await field(fieldName).setInputFiles(book);
    await expect(dialog).toBeVisible();
    await expect(field('工作表').locator('option')).toHaveCount(2);
    await field('工作表').selectOption('采购台账');
    await expect(dialog.getByRole('alert')).toContainText('合并单元格');
    await field('表头行').fill('2');
    await field('工作表选区').fill(range);
    await expect(button('使用此选区')).toBeDisabled();
    await click('预览选区');
    if (policy !== 'reject') {
      await expect(dialog.getByRole('alert')).toContainText('公式');
      await field('公式处理').selectOption(policy);
    }
    await expect(dialog.locator('table')).toContainText('001000');
    await expect(dialog.locator('table')).toContainText('2024-02-29');
    await click('使用此选区');
    await expect(dialog).toHaveCount(0);
  }
  const requests = [];
  const markdown = '| 编号 | 日期 | 数量 | 单价 |\n| --- | --- | --- | --- |\n' +
    [998,999,1000].map(n => '| ' + String(n).padStart(6,'0') + ' | 2024-02-29 | ' + n + ' | 2.5 |').join('\n')
    + '\n\n| 类别 | 金额 |\n| --- | --- |\n| 备注 | =1+1 |';
  const account = { id: 541, username: 'sheetqa', email: 'sheet@example.test', is_active: true, user_type: 'regular' };
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/auth/me')) return route.fulfill({ json: account });
    if (path.endsWith('/private-models/account')) return route.fulfill({ json: { available: true, model: 'table-fixture' } });
    if (!path.endsWith('/private-models/account/complete/stream')) return route.fulfill({ json: [] });
    requests.push(route.request().postDataJSON());
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body:
      [{ type: 'chunk', content: markdown }, { type: 'done', model: 'table-fixture', content: markdown, finish_reason: 'stop' }]
        .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') });
  });
  await page.evaluate(person => {
    for (const key of ['kb_account_server', 'kb_auth_server']) localStorage.setItem(key,'https://sheets.example.test/api/v1');
    localStorage.setItem('kb_auth_tokens', JSON.stringify({ access_token: 'fixture', refresh_token: 'fixture' }));
    localStorage.setItem('kb_auth_user', JSON.stringify(person));
  }, account);
  async function reopen() {
    await click('锁定本机密钥库'); await field('解锁口令').waitFor();
    await page.reload(); await field('解锁口令').fill(password); await click('解锁');
    await tab('任务');
  }
  await reopen();
  await tab('图表工具');
  const csv = field('CSV 数据');
  await choose('选择图表 CSV 或 XLSX 文件', 'A1000:E1002', 'cached');
  expect(await csv.inputValue()).toContain('001000,2024-02-29,1000,2.5,2500');
  await click('重新选表或选区');
  await expect(field('工作表')).toHaveValue('采购台账');
  await expect(field('工作表选区')).toHaveValue('A1000:E1002');
  await expect(field('公式处理')).toHaveValue('cached');
  await click('重置选区');
  await expect(dialog.getByRole('alert')).toContainText('合并单元格');
  await field('表头行').fill('2');
  await click('最后 50 行');
  await expect(field('工作表选区')).toHaveValue('A953:E1002');
  await expect(dialog.getByRole('alert')).toContainText('E953');
  await field('公式处理').selectOption('blank');
  await expect(dialog.getByRole('status')).toContainText('已留空 50');
  if (!native) {
    for (const dark of [true, false]) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(value => document.documentElement.classList.toggle('dark', value), dark);
      expect(await dialog.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= -1 && box.right <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1;
      })).toBe(true);
      await expect(button('使用此选区')).toBeEnabled();
    }
    await page.setViewportSize({ width: 1280, height: 850 });
    checks.push('light and dark 390px selection dialog');
  }
  await click('取消');
  expect((await csv.inputValue()).split('\n')).toHaveLength(4);
  checks.push('hidden sheet excluded, date and padded ID, last 50, cached/blank formulas, cancel preserves previous CSV');
  await choose('选择图表 CSV 或 XLSX 文件', 'A3:D1002');
  expect((await csv.inputValue()).split('\n')).toHaveLength(1001);
  const editor = page.locator('summary:visible').filter({hasText: '自定义 XLSX'});
  await editor.click();
  await field('列类型 D · 单价').selectOption('amount');
  await click('添加计算列');
  await expect(field('左列')).toHaveValue('2');
  await expect(field('右列')).toHaveValue('3');
  const exportPreview = page.getByRole('table', { name: 'XLSX 导出预览' });
  await expect(exportPreview).toContainText('=SUM(E2:E1001)');
  if (!native) {
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await expect(button('按设置导出 XLSX')).toBeEnabled();
    checks.push('390px table editing');
    await page.setViewportSize({ width: 1280, height: 850 });
  }
  await verifyNumbers(await download('按设置导出 XLSX'), 1251250, 1000);
  checks.push('1000 data rows, automatic product and full-column sum, independent XLSX readback');
  await tab('文档生成');
  const task = page.getByRole('region', { name: '文档任务', exact: true });
  await field('输出文件类型').selectOption('xlsx');
  await field('文档标题').fill('合成台账生成');
  await field('生成要求').fill('整理选区');
  await task.getByLabel('文档生成模型').selectOption({ label: '账号云端模型 · table-fixture' });
  const consent = task.getByRole('checkbox', { name: /我允许本次/ });
  await consent.check();
  await choose('选择任务参考文件','A1000:D1002');
  await expect(consent).not.toBeChecked();
  const accepted = await task.getByLabel('参考材料（可选）',{exact:true}).inputValue();
  expect(accepted.split('\n')).toHaveLength(4);
  await consent.check(); await click('开始生成');
  await expect.poll(() => requests.length).toBe(1);
  expect(JSON.parse(requests[0].messages.at(-1).content).source.content).toBe(accepted);
  expect(JSON.stringify(requests)).not.toMatch(/PRIVATE_MARKER|UNSELECTED_SHEET|000997/);
  await expect(button('复用输入新建')).toBeVisible();
  await editor.click();
  await field('工作表名称').fill('采购明细');
  await field('列类型 D · 单价').selectOption('amount');
  await click('添加计算列');
  await field('当前工作表').selectOption('1');
  await field('工作表名称').fill('台账备忘');
  await click('本表全部设为文本');
  const bytes = await download('按设置导出 XLSX');
  await verifyNumbers(bytes,7492.5);
  const zip = await JSZip.loadAsync(bytes);
  expect(await zip.file('xl/workbook.xml').async('text')).toContain('台账备忘');
  expect(await zip.file('xl/worksheets/sheet2.xml').async('text')).toContain('=1+1</t>');
  checks.push('explicit approval, accepted selection only, two named sheets, literal expression and recomputable formula');
  await reopen(); await tab('文档生成');
  await task.getByRole('button', { name: /合成台账生成/ }).click();
  await editor.click();
  await click('使用此版本上次的设置');
  await expect(field('工作表名称')).toHaveValue('采购明细');
  await expect(exportPreview).toContainText('=SUM(E2:E4)');
  const raw = await readVaultCiphertext(page);
  expect(raw).not.toContain('合成台账生成');
  const vault = await readFixtureSnapshot(page, password, raw);
  expect(JSON.stringify(vault)).not.toMatch(/UNSELECTED_SHEET|PRIVATE_MARKER/);
  expect(vault.toolRuns.some(t => t.tool === 'document.export-xlsx' && t.status === 'succeeded' && t.outputSha256)).toBe(true);
  checks.push('encrypted settings, download record, source version binding after lock and reopen');

  await tab('长任务'); await tab('流程编排');
  await choose('选择工作流 CSV 或 XLSX 文件', 'A1000:D1002');
  await expect(field('工作流 CSV')).toHaveValue(accepted);
  await field('工作流名称').fill('选表验收');
  for (const kind of ['表格输入','检查 CSV','导出文件']) await click('添加' + kind);
  for (const [from,to] of [[1,2],[2,3]]) {
    await field('前置步骤').selectOption({ index: from }); await field('后续步骤').selectOption({ index: to });
    await click('连接步骤');
  }
  await click('保存工作流');
  await choose('选择文件 · 表格输入','A3:D1002');
  await click('手动运行工作流');
  await expect(button('下载 XLSX')).toBeVisible({ timeout: 15000 });
  const archive = await JSZip.loadAsync(await download('下载 XLSX'));
  const sheet = await archive.file('xl/worksheets/sheet1.xml').async('text');
  expect(sheet).toMatch(/r="A1001"[^>]*>[^]*?001000<\/t>/);
  expect(sheet).toMatch(/r="B1001"[^>]*><v>45351<\/v>/);
  expect(sheet).not.toContain('PRIVATE_MARKER');
  checks.push('workflow selection, 1000-row file input, CSV inspection and typed export');
  await tab('自主多步骤与历史');
  await choose('导入任务 CSV / XLSX（CSV 400 KB，XLSX 2 MB）', 'A1000:E1002','blank');
  const office = page.getByRole('textbox', { name: '任务 CSV（可选）', exact: true });
  expect((await office.inputValue()).split('\n').at(-1)).toBe('001000,2024-02-29,1000,2.5,');
  await office.fill((await office.inputValue()) + '2500');
  expect((await office.inputValue()).split('\n').at(-1)).toBe('001000,2024-02-29,1000,2.5,2500');
  expect(requests).toHaveLength(1);
  checks.push('editable manual formula correction, no extra model requests');
}
