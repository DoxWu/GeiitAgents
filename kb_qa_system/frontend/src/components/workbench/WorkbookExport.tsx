import { useMemo, useState } from 'react';
import { Download, FileSpreadsheet, Plus, X } from 'lucide-react';
import {
  aggregateTypes, columnName, columnTypes, defaultWorkbookPlan, lastWorkbookPlan, operators, planWorkbook,
  type Aggregate, type Calculation, type ColumnType, type ExcelCell, type ExcelColumn, type SheetPlan, type WorkbookPlan,
} from '@/officeTasks/excelLayout';
import { displayValue } from '@/officeTasks/excelValues';
import { csvTable, workbookTables } from '@/officeTasks/xlsx';

interface Props {
  title: string; content: string; csv?: boolean; disabled: boolean;
  previous?: string; exportWith: (plan: WorkbookPlan) => Promise<void>;
}
const calculationFormats = { amount: columnTypes.amount, number: columnTypes.number, percent: columnTypes.percent };

function menu(values: Record<string, string>) {
  return Object.entries(values).map(([value, label]) => <option key={value} value={value}>{label}</option>);
}

function ColumnSettings({ column, index, set }: { column: ExcelColumn; index: number; set: (next: ExcelColumn) => void }) {
  const label = columnName(index) + ' · ' + column.header;
  const noCalculation = (type: ColumnType) => type === 'text' || type === 'date';
  return <div className="grid min-w-0 grid-cols-2 items-center gap-2 rounded-md border border-line p-2 sm:grid-cols-[minmax(0,1fr)_minmax(8rem,0.8fr)_minmax(7rem,0.65fr)]">
    <span title={label} className="col-span-2 truncate text-sm sm:col-span-1">{label}</span>
    <select aria-label={'列类型 ' + label} value={column.type} className="work-input min-w-0" onChange={e => {
      const type = e.target.value as ColumnType;
      set({ ...column, type, aggregate: noCalculation(type) ? 'none' : column.aggregate });
    }}>{menu(columnTypes)}</select>
    <select aria-label={'汇总方式 ' + label} value={column.aggregate} className="work-input min-w-0"
      disabled={noCalculation(column.type)} onChange={e => set({ ...column, aggregate: e.target.value as Aggregate })}>
      {menu(aggregateTypes)}
    </select>
  </div>;
}

function CalculationEditor({ value, columns, change }: {
  value: Calculation; columns: ExcelColumn[]; change: (next?: Calculation) => void;
}) {
  const operand = (key: 'left' | 'right', label: string) =>
    <label className="work-label">{label}<select aria-label={label} className="work-input" value={value[key]}
      onChange={e => change({ ...value, [key]: Number(e.target.value) })}>
      {columns.map((column, i) => <option key={i} value={i}>{columnName(i)} · {column.header}</option>)}
    </select></label>;
  return <div className="grid min-w-0 gap-3 rounded-lg border border-line bg-muted/40 p-3">
    <div className="flex items-center justify-between"><p className="text-sm font-medium">计算列 · {columnName(columns.length)}</p>
      <button className="work-icon" type="button" aria-label="移除计算列" onClick={() => change()}><X size={16} /></button>
    </div>
    <div className="grid min-w-0 gap-2 sm:grid-cols-3">
      <label className="work-label">计算列名称<input aria-label="计算列名称" className="work-input" maxLength={60} value={value.header}
        onChange={e => change({ ...value, header: e.target.value })} /></label>
      <label className="work-label">计算结果格式<select className="work-input" aria-label="计算结果格式" value={value.type}
        onChange={e => change({ ...value, type: e.target.value as Calculation['type'] })}>{menu(calculationFormats)}</select></label>
      <label className="work-label">计算列汇总<select className="work-input" aria-label="计算列汇总" value={value.aggregate}
        onChange={e => change({ ...value, aggregate: e.target.value as Aggregate })}>{menu(aggregateTypes)}</select></label>
      {operand('left', '左列')}
      <label className="work-label">运算<select className="work-input" aria-label="运算" value={value.operator}
        onChange={e => change({ ...value, operator: e.target.value as Calculation['operator'] })}>
        {Object.entries(operators).map(([key, name]) => <option key={key} value={key}>{name} {key}</option>)}
      </select></label>
      {operand('right', '右列')}
    </div>
    <p className="text-xs text-ink-secondary">每行按同一规则计算。任一输入为空时保留空白，汇总不包含空白格。</p>
  </div>;
}

function label(cell: ExcelCell) {
  if (cell.format === 'text') return cell.value;
  if (cell.format === 'percent') return (cell.value * 100).toFixed(2) + '%';
  if (cell.format === 'amount') return cell.value.toFixed(2);
  if (cell.format === 'date' || cell.format === 'datetime') return displayValue(String(cell.value), cell.format, false);
  return String(cell.value);
}

function Editor({ tables, title, previous, exportWith, disabled }: Props & { tables: string[][][] }) {
  const [index, select] = useState(0);
  const [plan, update] = useState(() => defaultWorkbookPlan(tables, title));
  const last = useMemo(() => lastWorkbookPlan(tables, previous), [tables, previous]);
  const sheet = plan.sheets[index];
  const result = useMemo(() => {
    try { return { sheets: planWorkbook(tables, plan) }; }
    catch (err) { return { error: err instanceof Error ? err.message : '请检查工作表设置。' }; }
  }, [tables, plan]);
  const preview = result.sheets?.[index];
  function patch(changes: Partial<SheetPlan>) {
    update({ sheets: plan.sheets.map((item, i) => i === index ? { ...item, ...changes } : item) });
  }
  function addCalculation() {
    const columns = sheet.columns;
    const left = columns.findIndex(c => /数量|用量|件数|quantity|^qty$/i.test(c.header));
    const right = columns.findIndex(c => /单价|price/i.test(c.header));
    const initial = columns.some(c => c.header === '小计') ? '计算结果' : '小计';
    patch({ calculation: { header: initial, operator: '*', type: 'amount', aggregate: 'SUM',
      left: left < 0 ? 0 : left, right: right < 0 ? Math.min(columns.length - 1, 1) : right } });
  }
  const cells = (row: ExcelCell[]) => row.map((cell, i) => {
    const formula = cell.format !== 'text' && cell.formula;
    return <td key={i} className="max-w-56 border-t border-line px-2.5 py-2 align-top">
      <div className="truncate" title={label(cell)}>{label(cell)}</div>
      {formula && <code className="whitespace-nowrap text-brand">={formula}</code>}
    </td>;
  });
  return <fieldset disabled={disabled} className="mt-3 grid min-w-0 gap-3">
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {last && <button className="work-command" type="button" onClick={() => update(last)}>使用此版本上次的设置</button>}
      <button className="work-command" type="button" onClick={() => update(defaultWorkbookPlan(tables, title))}>恢复默认格式</button>
      <button className="work-command" type="button" onClick={() => patch({
        columns: sheet.columns.map(c => ({ ...c, type: 'text', aggregate: 'none' })), calculation: undefined,
      })}>本表全部设为文本</button>
    </div>
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <label className="work-label">当前工作表<select className="work-input" aria-label="当前工作表" value={index}
        onChange={e => select(Number(e.target.value))}>
        {plan.sheets.map((s, i) => <option value={i} key={i}>{i + 1}. {s.name} · {tables[i].length - 1} 行</option>)}
      </select></label>
      <label className="work-label">工作表名称<input className="work-input" value={sheet.name} maxLength={31}
        onChange={e => patch({ name: e.target.value })}/></label>
    </div>
    <div className="grid min-w-0 gap-1.5">
      <p className="text-xs font-medium">各列格式和末行汇总</p>
      {sheet.columns.map((c, j) => <ColumnSettings key={j} column={c} index={j} set={next =>
        patch({ columns: sheet.columns.map((old, col) => col === j ? next : old) })} />)}
    </div>
    <p className="text-xs leading-5 text-ink-secondary">自动识别普通数字和年-月-日，编号可选文本。百分比列里 0.15 和 15% 均显示为 15%。源数据里的算式始终按文本写入。</p>
    {sheet.calculation
      ? <CalculationEditor columns={sheet.columns} value={sheet.calculation} change={calculation => patch({ calculation })} />
      : sheet.columns.length < 12 && <button type="button" className="work-command justify-self-start" onClick={addCalculation}><Plus size={15} />添加计算列</button>}
    {result.error && <p role="alert" className="text-sm text-danger">{result.error}</p>}
    {preview && <div className="grid min-w-0 gap-2">
      <p className="text-xs text-ink-secondary">预览前 {Math.min(4, preview.body.length)} 条{preview.footer && '及全表汇总'} · 本表共 {preview.formulaCount} 个公式</p>
      <div className="min-w-0 overflow-auto rounded-md border border-line">
        <table aria-label="XLSX 导出预览" className="w-full text-left text-xs">
          <thead className="bg-muted"><tr>{preview.headers.map((h, i) =>
            <th key={i} className="max-w-56 truncate px-2.5 py-2">{h}</th>)}</tr></thead>
          <tbody>{preview.body.slice(0, 4).map((row, i) => <tr key={i}>{cells(row)}</tr>)}</tbody>
          {preview.footer && <tfoot className="bg-muted font-medium"><tr>{cells(preview.footer)}</tr></tfoot>}
        </table>
      </div>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className="work-command bg-brand text-white" disabled={!preview}
        onClick={() => void exportWith(plan)}><Download size={15} />按设置导出 XLSX</button>
      <span className="text-xs text-ink-secondary">共 {tables.length} 张表 · 原数据不变</span>
    </div>
  </fieldset>;
}

export function WorkbookExport(props: Props) {
  const [opened, setOpened] = useState(false);
  const data = useMemo(() => {
    if (!opened) return;
    try { return { tables: props.csv ? [csvTable(props.content)] : workbookTables(props.content) }; }
    catch (err) { return { error: err instanceof Error ? err.message : '需要有效的表格。' }; }
  }, [opened, props.csv, props.content]);
  return <details className="mt-3 min-w-0 rounded-lg border border-line p-3" onToggle={e => { if (e.currentTarget.open) setOpened(true); }}>
    <summary className="cursor-pointer text-sm font-medium text-brand"><FileSpreadsheet className="mr-2 inline" size={16} />自定义 XLSX · 列格式与公式</summary>
    {data?.tables && <Editor key={props.csv ? JSON.stringify(data.tables[0][0]) : 'artifact'} {...props} tables={data.tables} />}
    {data?.error && <p role="alert" className="mt-2 text-xs text-danger">{data.error}</p>}
  </details>;
}
