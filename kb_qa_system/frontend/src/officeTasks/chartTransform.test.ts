import { expect, it } from 'vitest';
import { transformChart } from './chartTransform';
import { parseChartCsv } from './chart';

it('uses named columns and the original values when grouping or rescaling', () => {
  const input = { title:'核对', unit:'万', chartType:'bar' as const, categoryColumn:1, valueColumn:0, valueColumns:[2,0], csv:'数量,地区,销售额\n2,"东,区",10000\n4,"东,区",30000\n6,西,40000' };
  const mean = transformChart(input, { aggregate:'mean', match:'东', divisor:10000 });
  expect(parseChartCsv(mean.csv)).toEqual({ headers:['地区','销售额','数量'], rows:[['东,区','2','0.0003']] });
  expect(() => transformChart(input, { aggregate:'sum', match:'空', divisor:1 })).toThrow('没有符合');
  expect(parseChartCsv(input.csv).rows).toHaveLength(3);
});

it('aggregates a full year before applying the drawing row limit', () => {
  const days = Array.from({length:365}, (_, i) => new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10) + ',1');
  const input = { title:'全年', unit:'项', chartType:'bar' as const, categoryColumn:0, valueColumn:1, csv:['日期,数量', ...days].join('\n') };
  const {rows} = parseChartCsv(transformChart(input, {aggregate:'month', match:'', divisor:1}).csv);
  expect(rows).toHaveLength(12);
  expect(rows[1]).toEqual(['2026-02', '28']);
  expect(rows.reduce((sum,row) => sum + Number(row[1]), 0)).toBe(365);
});
