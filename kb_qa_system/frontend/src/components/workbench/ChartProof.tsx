import { useMemo } from 'react';
import { checkChart, parseChartCsv, type ChartInput } from '@/officeTasks/chart';
import { beginProof, compareReadings, numericHint, proofInput, type ChartProof } from '@/officeTasks/chartProof';
import { Hint } from './Hint';

const confidence = { label: '图中标值', estimate: '估读', unclear: '不清楚' };
interface Props {
  proof: ChartProof;
  current?: ChartInput;
  disabled: boolean;
  update: (next?: ChartProof) => void;
  apply: (input: ChartInput) => void;
}
export function ChartProofPanel({ proof, current, disabled, update, apply }: Props) {
  const { source, edited } = proof, { input } = source;
  const original = useMemo(() => parseChartCsv(input.csv), [input]);
  const changes = useMemo(() => compareReadings(current, input), [current, input]);
  const sources = new Map(source.readings?.map(r => [r.row + ':' + r.column, r.source]));
  const columns = [input.categoryColumn, ...(input.valueColumns ?? [input.valueColumn])];
  const numeric = (col: number) => col !== input.categoryColumn || input.chartType === 'scatter';
  let issue = '', result: ReturnType<typeof checkChart> | undefined;
  try { result = checkChart(proofInput(proof)); } catch (e) { issue = e instanceof Error ? e.message : '请核对表格。'; }
  function edit(row: number, col: number, value: string) {
    const rows = edited.rows.slice(); rows[row] = rows[row].slice(); rows[row][col] = value;
    update({ ...proof, edited: { ...edited, rows } });
  }
  if (proof.accepted) return <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
    <span>已保留图片识别原表与校对稿</span>
    <button className="work-command" disabled={disabled} onClick={() => update({ ...proof, accepted: false })}>重新校对</button>
    <button className="work-command" disabled={disabled} onClick={() => update()}>移除校对记录</button>
  </div>;
  return <fieldset disabled={disabled} className="mt-4 grid min-w-0 gap-3 rounded-lg border border-line p-3 text-sm" aria-label="图片读数校对">
    <div className="flex flex-wrap items-center gap-2"><h2 className="font-semibold">读数校对 · {input.title}</h2><Hint label="识别来源和差异">来源由模型标注，不代表统计置信度。按分类与系列名对照当前表格，跳过重名及未匹配项。原始识别值和校对稿保存在本机草稿，原图仅当次查看。</Hint>
      {changes.size > 0 && <span className="text-brand">与当前表 {changes.size} 处不同</span>}
    </div>
    {!!source.notes.length && <p className="break-words text-ink-secondary">识别说明：{source.notes.join('；')}</p>}
    <label className="work-label max-w-60">校对单位<input aria-label="校对单位" className="work-input" maxLength={20} value={proof.unit} onChange={e => update({ ...proof, unit: e.target.value })} /></label>
    <div className="max-h-96 min-w-0 overflow-auto"><table className="w-full text-left" aria-label="识别原值与校对值">
      <thead className="sticky top-0 bg-surface"><tr>{columns.map(col => <th key={col} className="min-w-36 break-words px-2 py-2">{edited.headers[col]}</th>)}</tr></thead>
      <tbody>{edited.rows.map((row, r) => <tr key={r}>{columns.map(col => {
        const key = r + ':' + col, raw = original.rows[r][col], source = sources.get(key);
        const hint = numeric(col) ? numericHint(row[col]) : undefined;
        return <td className="min-w-36 border-t border-line p-2 align-top" key={col}>
          <div className="mb-1 break-all text-xs text-ink-secondary">{numeric(col) ? !raw.trim() ? '缺失' : source ? confidence[source] : '未标注' : '原文'}：{raw || '空'}</div>
          {changes.has(key) && <div className="mb-1 break-all text-xs text-brand">当前表：{changes.get(key)}</div>}
          <input className="work-input w-full min-w-0" aria-label={'校对第' + (r + 1) + '行：' + edited.headers[col]} value={row[col]} maxLength={numeric(col) ? 100 : 60} onChange={e => edit(r, col, e.target.value)} />
          {hint && <div className="mt-1 text-xs text-danger">{hint.issue} {hint.suggestion && <button className="underline" onClick={() => edit(r, col, hint.suggestion!)}>使用 {hint.suggestion}</button>}</div>}
          {raw !== row[col] && <button className="mt-1 text-xs text-brand" onClick={() => edit(r, col, raw)}>还原原值</button>}
        </td>;
      })}</tr>)}</tbody>
    </table></div>
    {issue && <p className="text-danger">{issue}</p>}
    {result && <p>校对合计：{result.series.map(s => s.label + ' ' + Number(s.points.reduce((sum, p) => sum + p.value, 0).toPrecision(12)) + proof.unit).join(' · ')}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button className="work-command bg-brand text-white" disabled={!result} onClick={() => result && apply(result.input)}>确认校对并载入</button>
      <button className="work-command" onClick={() => update(beginProof(source))}>还原识别原表</button>
      <button className="work-command" onClick={() => update()}>保留当前表，放弃校对</button>
    </div>
  </fieldset>;
}
