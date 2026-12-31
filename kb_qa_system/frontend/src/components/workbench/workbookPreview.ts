import type { ParsedWorkbookSheet, SheetBounds, SheetDetails, SheetSelection } from '@/officeTasks/xlsx';

export type SelectedSheet = ParsedWorkbookSheet & { notice?: string };
export type Fields = { sheetName: string; range: string; header: string; formulas: NonNullable<SheetSelection['formulas']>; rawNumbers: boolean };
type Preview = { sheet?: SelectedSheet; info?: SheetDetails; bounds?: SheetBounds; error?: string };
export type Session = {
  file: File; data: ArrayBuffer; names: string[]; fields: Fields; preview: Preview;
  limit: number; done: (result?: SelectedSheet, fields?: Fields) => void;
};
export const defaults = (sheetName = ''): Fields => ({ sheetName, range: '', header: '', formulas: 'reject', rawNumbers: false });

export async function inspect(data: ArrayBuffer, fields: Fields, limit: number, names?: string[]): Promise<Preview> {
  const view: Preview = {};
  try {
    const { parseFirstXlsxSheet } = await import('@/officeTasks/xlsx');
    const sheet = await parseFirstXlsxSheet(data, {
      sheetName: fields.sheetName || undefined, range: fields.range, rawNumbers: fields.rawNumbers, formulas: fields.formulas,
      headerRow: fields.header.trim() ? Number(fields.header) : undefined,
      onSheets: values => names?.push(...values),
      onBounds: bounds => { view.bounds = bounds; },
      onDetails: info => { view.info = info; },
    });
    if (sheet.csv.length > limit) throw new Error('当前任务最多 ' + limit.toLocaleString() + ' 字符，请缩小选区。');
    const info = view.info;
    const warnings = [
      info ? '范围 ' + info.range + ' · 表头第 ' + info.header + ' 行 · ' + info.rows + ' 条数据' : '',
      info?.formulaCount && (fields.formulas === 'cached'
        ? '读取了 ' + info.formulaCount + ' 个公式缓存值，可能过期，请复核。'
        : '已留空 ' + info.formulaCount + ' 个公式格（' + info.blanked.join('、') + (info.formulaCount > 10 ? '…' : '') + '），请手动补填。'),
      info?.percentCount && '百分比按原数值读取，例如 15% 读为 0.15。',
    ].filter(Boolean);
    view.sheet = { ...sheet, notice: warnings.join(' ') };
  } catch (err) {
    view.error = err instanceof Error ? err.message : '无法读取工作表。';
  }
  return view;
}
