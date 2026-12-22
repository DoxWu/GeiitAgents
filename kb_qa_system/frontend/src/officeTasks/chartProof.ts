import { chartStructure, checkChart, parseChartCsv, type ChartData, type ChartInput } from './chart';
import { parseChartImageDraft, type ChartImageDraft } from './chartFromImage';

export interface ChartProof {
  source: ChartImageDraft;
  edited: ChartData;
  unit: string;
  accepted: boolean;
}
const csvCell = (v: string) => /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
function csv(data: ChartData) {
  return [data.headers, ...data.rows].map(row => row.map(csvCell).join(',')).join('\n');
}
export function proofInput(proof: ChartProof): ChartInput {
  return { ...proof.source.input, csv: csv(proof.edited), unit: proof.unit };
}
export function beginProof(source: ChartImageDraft): ChartProof {
  return { source, edited: parseChartCsv(source.input.csv), unit: source.input.unit, accepted: false };
}
export function restoreProof(saved: ChartProof): ChartProof {
  const { input, notes, readings } = saved.source;
  const source = parseChartImageDraft(JSON.stringify({ ...input, valueColumns: input.valueColumns ?? [input.valueColumn], notes, readings }));
  const { data } = chartStructure(proofInput({ ...saved, source }));
  const baseline = parseChartCsv(input.csv);
  if (data.rows.length !== baseline.rows.length || data.headers.length !== baseline.headers.length) throw new Error('校对稿行列不匹配。');
  const proof = { source, edited: data, unit: saved.unit, accepted: saved.accepted === true };
  if (proof.accepted) checkChart(proofInput(proof));
  return proof;
}

export function numericHint(raw: string) {
  const value = raw.trim();
  if (!value || /^(?:N\/A|null|--?|—|不详|未知|缺失)$/i.test(value)) return { issue: '缺失，需补录' };
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) return;
  const match = value.match(/^([￥¥$€£]?)([-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)(%|％|万元|元|美元)?$/);
  if (!match || match[1] && match[3]) return { issue: '请核对数字格式' };
  const issue = /[%％]/.test(value) ? '百分数，按百分数填写' : match[1] || match[3] ? '金额，核对币种与单位' : '含千位分隔符';
  return { issue, suggestion: match[2].replace(/,/g, '') };
}

// Match series by header and categories by label, never by row number. Reordered
// input and duplicate labels must not silently turn into bogus comparisons.
export function compareReadings(current: ChartInput | undefined, incoming: ChartInput) {
  const changes = new Map<string,string>();
  if (!current) return changes;
  try {
    const { data: before, valueColumns } = chartStructure(current, true);
    const { data: after, valueColumns: next } = chartStructure(incoming);
    const label = (row: string[]) => row[current.categoryColumn].trim();
    const index = new Map<string, string[] | null>();
    for (const row of before.rows) index.set(label(row), index.has(label(row)) ? null : row);
    const labels = after.rows.map(row => row[incoming.categoryColumn].trim());
    after.rows.forEach((row, i) => {
      const old = index.get(labels[i]);
      if (!old || !labels[i] || labels.indexOf(labels[i]) !== labels.lastIndexOf(labels[i])) return;
      for (const col of next) {
        const prev = before.headers.indexOf(after.headers[col]);
        if (valueColumns.includes(prev) && (old[prev].trim() !== row[col].trim() || current.unit !== incoming.unit)) {
          changes.set(i + ':' + col, (old[prev] || '空') + (current.unit ? ' ' + current.unit : ''));
        }
      }
    });
  } catch { /* An unfinished current CSV may not yet support comparison. */ }
  return changes;
}
