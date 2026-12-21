import { checkChart, parseChartCsv, type ChartInput } from './chart';

export type Transform = { match: string; aggregate: 'none' | 'sum' | 'mean' | 'month'; divisor: number };
export const defaultTransform: Transform = { match: '', aggregate: 'none', divisor: 1 };
const csvCell = (value: string) => /[",\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;

/** Read the unchanged snapshot on each run, never scale or aggregate an already converted value. */
export function transformChart(input: ChartInput, settings: Transform): ChartInput {
  const { match, aggregate, divisor } = settings;
  if (!Number.isFinite(divisor) || divisor <= 0) throw new Error('换算除数必须大于零。');
  const { headers, rows } = parseChartCsv(input.csv, true);
  const kept = rows.filter(row => !match || row[input.categoryColumn]?.includes(match));
  if (!kept.length) throw new Error('没有符合筛选条件的行，原始数据未更改。');
  const encode = (records: string[][]) => records.map(row => row.map(csvCell).join(',')).join('\n');
  const checked = checkChart({ ...input, csv: encode([headers, ...kept]), chartType: 'bar' }, true);
  const groups = new Map<string, { label: string; values: number[]; count: number }>();
  checked.points.forEach(({ label }, index) => {
    if (aggregate === 'month') {
      const date = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(label);
      if (!date || new Date(Date.UTC(+date[1], +date[2] - 1, +date[3])).toISOString().slice(0, 10) !== [date[1], date[2].padStart(2,'0'), date[3].padStart(2,'0')].join('-')) throw new Error('第 ' + (index + 1) + ' 行分类需为有效日期（YYYY-MM-DD）。');
      label = date[1] + '-' + date[2].padStart(2, '0');
    }
    const key = aggregate === 'none' ? String(index) : label;
    const item = groups.get(key) ?? { label, values: checked.series.map(() => 0), count: 0 };
    checked.series.forEach((series, n) => { item.values[n] += series.points[index].value; });
    item.count++; groups.set(key, item);
  });
  const result = Array.from(groups.values(), ({ label, values, count }) => [label, ...values.map(v => String(Number((v / divisor / (aggregate === 'mean' ? count : 1)).toPrecision(15))))]);
  const csv = encode([[headers[input.categoryColumn], ...checked.series.map(series => series.label)], ...result]);
  const next = { ...input, csv, categoryColumn: 0, valueColumn: 1, valueColumns: checked.series.map((_, i) => i + 1) };
  checkChart(next);
  return next;
}
