import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { checkChart } from './chart';
import { parseChartImageDraft } from './chartFromImage';
import { beginProof, compareReadings, numericHint, proofInput, restoreProof } from './chartProof';
import { exportChartXlsx } from './xlsx';

const chart = { title: '营收', unit: '元', csv: '月份,收入\n一月,"¥1,200"\n二月,', categoryColumn: 0, valueColumns: [1], chartType: 'bar' };
it('restores both original and corrected values and exports the confirmed numeric total', async () => {
  const source = parseChartImageDraft(JSON.stringify({ ...chart, readings: [{ row: 0, column: 1, source: 'estimate' }, { row: 45, column: 5, source: 'label' }] }));
  expect(source.readings).toHaveLength(1);
  const proof = beginProof(source);
  expect(() => checkChart(proofInput(proof))).toThrow();
  proof.edited.rows[0][1] = numericHint(proof.edited.rows[0][1])!.suggestion!;
  proof.edited.rows[1][1] = '980.25'; proof.accepted = true;
  const reopened = restoreProof(JSON.parse(JSON.stringify(proof)));
  expect(reopened.source.input.csv).toBe(chart.csv);
  const input = proofInput(reopened);
  const zip = await JSZip.loadAsync(await exportChartXlsx(input));
  const sheet = new DOMParser().parseFromString(await zip.file('xl/worksheets/sheet1.xml')!.async('text'), 'application/xml');
  const total = Array.from(sheet.getElementsByTagNameNS('*', 'v')).reduce((sum, v) => sum + Number(v.textContent), 0);
  expect(total).toBe(2180.25);
  expect(total).toBe(checkChart(input).points.reduce((sum, p) => sum + p.value, 0));
});
it('matches reordered categories and series, skips ambiguous duplicates and preserves unknown confidence', () => {
  const incoming = parseChartImageDraft(JSON.stringify({ ...chart, csv:'月份,收入\n一月,30\n二月,14\n三月,7',
    readings: [{ row: 2, column: 1, source: 'label' }, { row: 2, column: 1, source: 'estimate' }] }));
  expect(incoming.readings).toEqual([{ row: 2, column: 1, source: 'unclear' }]);
  const old = { ...incoming.input, csv:'月份,成本,收入\n二月,1,14\n一月,2,17\n三月,5,3\n三月,4,1', valueColumns: [1,2] };
  expect([...compareReadings(old, incoming.input)]).toEqual([['0:1','17 元']]);
  expect(numericHint('1,50')?.suggestion).toBeUndefined(); expect(numericHint('12%')?.suggestion).toBe('12');
});
