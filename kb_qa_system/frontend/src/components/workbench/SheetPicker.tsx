import { useEffect, useRef, useState } from 'react';
import { Modal } from '@/components/common';
import { parseChartCsv } from '@/officeTasks/chart';
import { columnName } from '@/officeTasks/excelLayout';
import { defaults, inspect, type Fields, type Session } from './workbookPreview';

export function SheetPicker({ session }: { session: Session }) {
  const [fields, setFields] = useState(session.fields);
  const [view, setView] = useState(session.preview);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const close = () => session.done();
  async function preview(next = fields) {
    const version = ++request.current;
    setFields(next);
    setView(next.sheetName === fields.sheetName ? { bounds: view.bounds } : {});
    setBusy(true);
    const result = await inspect(session.data, next, session.limit);
    if (version !== request.current) return;
    setBusy(false); setView(result);
  }
  function edit(changes: Partial<Fields>) {
    request.current++;
    setBusy(false); setFields({ ...fields, ...changes }); setView({ bounds: view.bounds });
  }
  const bounds = view.bounds;
  const rows = view.sheet && parseChartCsv(view.sheet.csv, true);
  function lastRows() {
    if (!bounds) return;
    const first = Math.max((Number(fields.header) || bounds.firstRow) + 1, bounds.lastRow - 49);
    const range = columnName(bounds.firstColumn) + first
      + ':' + columnName(bounds.lastColumn) + bounds.lastRow;
    void preview({ ...fields, range, header: fields.header || String(bounds.firstRow) });
  }
  return <Modal open onClose={close} title="选择工作表和数据范围" bodyClassName="max-h-[65dvh] overflow-auto"
    footer={<>
      <button type="button" className="work-command" onClick={close}>取消</button>
      <button type="button" className="work-command bg-brand text-white" disabled={busy || !view.sheet}
        onClick={() => session.done(view.sheet, fields)}>使用此选区</button>
    </>}>
    <div className="grid min-w-0 gap-3 text-sm text-ink">
      <p className="truncate text-xs text-ink-secondary" title={session.file.name}>{session.file.name} · 仅本机读取</p>
      <label className="work-label">工作表<select aria-label="工作表" className="work-input"
        value={fields.sheetName} onChange={e => void preview(defaults(e.target.value))}>
        {session.names.map(name => <option key={name}>{name}</option>)}
      </select></label>
      <div className="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-2">
        <label className="work-label">选区<input aria-label="工作表选区" className="work-input" maxLength={32}
          value={fields.range} placeholder="例如 B950:D1001" onChange={e => edit({ range: e.target.value })}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void preview(); } }} /></label>
        <label className="work-label">表头行<input inputMode="numeric" aria-label="表头行" className="work-input" maxLength={7}
          value={fields.header} placeholder="选区首行" onChange={e => edit({ header: e.target.value })} /></label>
      </div>
      <p className="text-xs text-ink-secondary">选区留空读取整表。只取表尾数据时，可填写上方的表头行号。最多 2,000 条、12 列。</p>
      <label className="work-label">公式处理<select className="work-input" aria-label="公式处理" value={fields.formulas}
        onChange={e => void preview({ ...fields, formulas: e.target.value as Fields['formulas'] })}>
        <option value="reject">遇到公式先提示</option>
        <option value="cached">使用保存的缓存值（可能已过期）</option>
        <option value="blank">公式格留空，稍后手动填写</option>
      </select></label>
      <label className="flex items-center gap-2 text-xs">
        <input type="checkbox" checked={fields.rawNumbers} onChange={e => void preview({ ...fields, rawNumbers: e.target.checked })} />
        日期和补零编号使用底层数值
      </label>
      <div className="flex flex-wrap gap-2">
        {(fields.range || fields.header || fields.rawNumbers || fields.formulas !== 'reject') && <button type="button" className="work-command"
          disabled={busy} onClick={() => void preview(defaults(fields.sheetName))}>重置选区</button>}
        {bounds && bounds.lastRow > bounds.firstRow && <button type="button" className="work-command"
          disabled={busy} onClick={() => void lastRows()}>最后 50 行</button>}
        <button type="button" className="work-command" disabled={busy} onClick={() => void preview()}>{busy ? '正在读取…' : '预览选区'}</button>
      </div>
      {view.error && <p role="alert" className="break-words text-xs text-danger">{view.error}</p>}
      {rows && <div className="min-w-0 space-y-2">
        <p role="status" className="text-xs text-ink-secondary">{view.sheet?.notice}</p>
        <div className="max-h-48 overflow-auto rounded-md border border-line">
          <table aria-label="选区预览" className="w-full text-left text-xs"><thead className="sticky top-0 bg-muted">
            <tr>{rows.headers.map((h, i) => <th key={i} className="whitespace-nowrap px-2.5 py-2">{h}</th>)}</tr>
          </thead><tbody>{rows.rows.map((row, i) => {
            const middle = rows.rows.length > 6 && i >= 3 && i < rows.rows.length - 2;
            if (middle) return i === 3 ? <tr key={i}><td colSpan={row.length} className="px-2 py-1 text-ink-secondary">…另有 {rows.rows.length - 5} 行…</td></tr> : null;
            return <tr key={i}>{row.map((c, j) => <td key={j} title={c} className="max-w-48 truncate border-t border-line px-2.5 py-1.5">{c}</td>)}</tr>;
          })}</tbody></table>
        </div>
      </div>}
    </div>
  </Modal>;
}
