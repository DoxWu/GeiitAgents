import { MAX_SOURCE_ROWS, parseChartCsv } from '@/officeTasks/chart';
export interface TablePort { nodeId: string; path: string }

function decode(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}
const cell = (value: unknown) => {
  if (!['string','number','boolean'].includes(typeof value)) throw new Error('明细单元格必须是文字、数字或布尔值。');
  return '"' + String(value).replace(/"/g, '""') + '"';
};
export function sourceCsv(raw: string, path: string, forImport = false): string {
  let value: unknown = decode(raw);
  for (const key of path ? path.split('.') : []) {
    if (!key || !value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, key)) throw new Error('未找到映射字段：' + path + '，请检查上游输出。');
    value = decode((value as Record<string, unknown>)[key]);
  }
  if (typeof value === 'string') { parseChartCsv(value, forImport); return value; }
  const limit = forImport ? MAX_SOURCE_ROWS : 50;
  if (!Array.isArray(value) || !value.length || value.length > limit) throw new Error('请将字段映射到 CSV 或 1–' + limit + ' 条对象明细。');
  const headers = Object.keys(value[0] ?? {});
  if (headers.length < 2 || headers.length > 12) throw new Error('明细需要 2–12 列。');
  const lines = value.map((row, index) => {
    if (!row || Array.isArray(row) || typeof row !== 'object' || Object.keys(row).length !== headers.length || headers.some(key => !Object.prototype.hasOwnProperty.call(row, key))) throw new Error('第 ' + (index + 1) + ' 条明细与表头不匹配。');
    return headers.map(key => cell(row[key])).join(',');
  });
  const csv = [headers.map(cell).join(','), ...lines].join('\n');
  parseChartCsv(csv, forImport);
  return csv;
}
