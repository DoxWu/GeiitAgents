import JSZip from 'jszip';
import * as Excel from 'styled-exceljs';
import { expect, it } from 'vitest';
import { defaultWorkbookPlan, normalizeSheetName, planWorkbook } from './excelLayout';
import { exportCsvXlsx, exportMarkdownTableXlsx, parseFirstXlsxSheet, workbookTables } from './xlsx';

const budget = [
  '| 编号 | 日期 | 数量 | 单价 | 税率 | 备注 |',
  '| --- | --- | --- | --- | --- | --- |',
  '| 00012 | 2024-02-29 | 3 | 5.15 | 8% | =SUM(A1:B2) |',
  '| 8888888888888888 | 2026-01-02 14:20 | 2 | 1,023.2 | 10% | +123 |',
  '| 123 | 2026-05-01 | | 11.50 | 6% | =HYPERLINK("https://example.invalid") |',
].join('\n');
const source = budget + '\n\n| 项目 | 金额 |\n|---|---|\n|会议|120|';
function settings() {
  const plan = defaultWorkbookPlan(workbookTables(source), '预算');
  const [first, second] = plan.sheets;
  first.name = '采购明细';
  first.columns[0].type = 'text';
  first.columns[1].type = 'date';
  first.columns[2].aggregate = 'SUM';
  first.columns[3].type = 'amount';
  first.columns[4].type = 'percent';
  first.columns[4].aggregate = 'AVERAGE';
  first.calculation = { left: 2, right: 3, type: 'amount', operator: '*', header: '小计', aggregate: 'SUM' };
  second.name = '收入'; second.columns[1].type = 'amount';
  return plan;
}

it('round trips named sheets, dates, totals, persisted values and safe literal formula-looking text', async () => {
  const plan = settings();
  const bytes = await exportMarkdownTableXlsx(source, '预算', plan);
  const book = Excel.read(bytes, { type: 'array', cellDates: true, cellNF: true, cellFormula: true });
  expect(book.SheetNames).toEqual(['采购明细','收入']);
  const sheet = book.Sheets['采购明细'];
  expect(sheet.A2).toMatchObject({ t: 's', v: '00012' });
  expect(sheet.A3).toMatchObject({ t: 's', v: '8888888888888888' });
  expect(sheet.A4).toMatchObject({ t: 's', v: '123' });
  expect(sheet.B2).toMatchObject({ t: 'd', z: 'yyyy-mm-dd' });
  expect(sheet.B3).toMatchObject({ t: 'd', z: 'yyyy-mm-dd hh:mm:ss' });
  expect(sheet.D3).toMatchObject({ t: 'n', v: 1023.2 });
  expect(sheet.E2).toMatchObject({ t: 'n', v: 0.08, z: '0.00%' });
  expect(sheet.F2).toMatchObject({ t: 's', v: '=SUM(A1:B2)' });
  expect(sheet.F4.f).toBeUndefined();
  expect(sheet.G2).toMatchObject({ t: 'n', v: 15.45, f: 'C2*D2' });
  expect(sheet.G3).toMatchObject({ t: 'n', v: 2046.4, f: 'C3*D3' });
  expect(sheet.G4?.f).toBeUndefined();
  expect(sheet.G5).toMatchObject({ t: 'n', v: 2061.85, f: 'SUM(G2:G4)' });
  expect(sheet.E5).toMatchObject({ t: 'n', v: 0.08, f: 'AVERAGE(E2:E4)' });
  expect(sheet.C5).toMatchObject({ t: 'n', v: 5, f: 'SUM(C2:C4)' });
  expect(sheet['!autofilter']).toEqual({ ref: 'A1:G4' });
  const zip = await JSZip.loadAsync(bytes);
  expect(Object.keys(zip.files).some(name => name.includes('externalLink'))).toBe(false);
  expect(await zip.file('xl/workbook.xml')!.async('text')).toContain('fullCalcOnLoad="1"');
  await expect(parseFirstXlsxSheet(bytes)).rejects.toThrow('G2');
  const back = await parseFirstXlsxSheet(bytes, { formulas: 'cached', range: 'A2:G3', headerRow: 1 });
  expect(back.csv).toContain('00012,2024-02-29,3,5.15,0.08,=SUM(A1:B2),15.45');
  expect(back.csv).toContain('2026-01-02 14:20:00');
  const blank = await parseFirstXlsxSheet(bytes, { formulas: 'blank', range: 'A1:G2' });
  expect(blank.csv.endsWith('=SUM(A1:B2),')).toBe(true);
  expect((await parseFirstXlsxSheet(bytes, { sheetName: '收入' })).csv).toBe('项目,金额\n会议,120');
});

it('rejects mismatched layouts, accidental precision loss and unapproved formula syntax', async () => {
  const tables = workbookTables(source);
  const plan = settings();
  plan.sheets[1].name = plan.sheets[0].name;
  expect(() => planWorkbook(tables, plan)).toThrow('重复');
  plan.sheets[1].name = '收入';
  plan.sheets[0].columns[0].type = 'number';
  expect(() => planWorkbook(tables, plan)).toThrow('A2');
  plan.sheets[0].columns[0].type = 'text';
  plan.sheets[0].columns[3].header = 'price';
  expect(() => planWorkbook(tables, plan)).toThrow('表头');
  for (const change of [{ operator: '&' }, { operator: 'WEBSERVICE' }, { left: 20 }, { right: -1 }, { type: 'date' }, { aggregate: 'SUM(M1)' }]) {
    const invalid = settings();
    Object.assign(invalid.sheets[0].calculation!, change);
    await expect(exportMarkdownTableXlsx(source, '标题', invalid)).rejects.toThrow();
  }
  const zero = settings();
  zero.sheets[0].calculation!.operator = '/';
  await expect(exportMarkdownTableXlsx(source.replace('| 5.15 |', '| 0 |'), '标题', zero)).rejects.toThrow('G2');
  expect(normalizeSheetName('  \'  项目  \' ')).toBe('项目');
  expect(normalizeSheetName('一'.repeat(30) + '🦊')).toBe('一'.repeat(30));
});

it('preserves 2,000 data rows and allows a discontiguous header above a tail range', async () => {
  const data = Array.from({ length: 2000 }, (_, i) => [String(i + 1).padStart(6, '0'), (i + 1).toString()]);
  const csv = '编号,数量\n' + data.map(row => row.join(',')).join('\n');
  const bytes = await exportCsvXlsx(csv, '台账');
  const book = await JSZip.loadAsync(bytes);
  const path = 'xl/worksheets/sheet1.xml';
  const text = await book.file(path)!.async('text');
  book.file(path, text.replace('</sheetData>', '<row r="30000"><c r="Z30000" s="1"/></row></sheetData><mergeCells><mergeCell ref="A20:B20"/></mergeCells>'));
  const changed = await book.generateAsync({ type: 'uint8array' });
  await expect(parseFirstXlsxSheet(changed)).rejects.toThrow('A20:B20');
  const range = { range: '$A$1999:$B$2001', headerRow: 1 };
  expect((await parseFirstXlsxSheet(changed, range)).csv).toBe('编号,数量\n001998,1998\n001999,1999\n002000,2000');
  for (const bad of ['A1:',':B22','A2:B2003','A1:XFE23','A0:B2']) await expect(parseFirstXlsxSheet(changed, { range: bad })).rejects.toThrow();
  expect((await parseFirstXlsxSheet(bytes)).csv).toBe(csv);
}, 30000);

it('supports framed and unframed Markdown, escaped separators and explicit empty cells', () => {
  const text = '报表 | 说明\n\n姓名 | 说明\n:-- | --:\n甲 | 路径\\|详情\n乙 | 正常<br>换行\n\n| 编号 | 数量 |\n| --- | --- |\n| 001 | |';
  expect(workbookTables(text)).toEqual([
    [['姓名','说明'], ['甲','路径|详情'], ['乙','正常\n换行']], [['编号','数量'], ['001','']],
  ]);
  expect(() => workbookTables('标题 | 描述\n正文 | 说明')).toThrow('没有可导出');
  expect(() => workbookTables('名称 | 数据\n-- | -- | --\n月 | 1')).toThrow('分隔行');
  expect(() => workbookTables('甲|乙\n---|---\n1|2\n\n'.repeat(21))).toThrow('20 张');
});
