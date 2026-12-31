import { expect, it } from 'vitest';
import { parseChartCsv } from '@/officeTasks/chart';
import { sourceCsv } from './tablePort';

it('round trips an approved near-limit table via inspect_csv without inflating it with unnecessary quoting', () => {
  const data = { headers: ['日期', '摘要'], rows: Array.from({ length: 2000 }, () => ['2024-02-29','a'.repeat(37)]) };
  const csv = sourceCsv(JSON.stringify(data), '', true);
  expect(csv.length).toBeGreaterThan(97000);
  expect(parseChartCsv(csv, true)).toEqual(data);
  const quoted = { headers: ['a','b'], rows: [['a"b',','], ['\n', '']] };
  expect(parseChartCsv(sourceCsv(JSON.stringify(quoted), ''))).toEqual(quoted);
});
