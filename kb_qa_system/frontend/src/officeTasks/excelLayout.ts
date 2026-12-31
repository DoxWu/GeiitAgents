import { dateSerial, exactExcelNumber } from './excelValues';

export const columnTypes = { auto: '自动', text: '文本 / 编号', number: '数值', amount: '金额', percent: '百分比', date: '日期或时间' };
export const aggregateTypes = { none: '不汇总', SUM: '合计', AVERAGE: '平均值', MAX: '最大值', MIN: '最小值', COUNT: '数值计数' };
export const operators = { '+': '加', '-': '减', '*': '乘', '/': '除' };
export type ColumnType = keyof typeof columnTypes;
export type Aggregate = keyof typeof aggregateTypes;
export type ExcelColumn = { header: string; type: ColumnType; aggregate: Aggregate };
export type Calculation = {
  header: string; type: 'number' | 'amount' | 'percent'; aggregate: Aggregate;
  left: number; right: number; operator: keyof typeof operators;
};
export type SheetPlan = { name: string; columns: ExcelColumn[]; calculation?: Calculation };
export type WorkbookPlan = { sheets: SheetPlan[] };
type NumericFormat = 'date' | 'datetime' | 'amount' | 'percent' | 'number';
export type ExcelCell = { value: string; format: 'text' } | { value: number; format: NumericFormat; formula?: string };
export type PlannedSheet = { name: string; headers: string[]; body: ExcelCell[][]; footer?: ExcelCell[]; formulaCount: number };

export function columnName(index: number): string {
  let value = index + 1, result = '';
  while (value > 0) { const remainder = (value - 1) % 26; result = String.fromCharCode(65 + remainder) + result; value = Math.floor((value - 1) / 26); }
  return result;
}

// The immutable source artifact already contains headers and data. Reuse only
// choices from the same artifact, never load user-provided formula strings.
export function workbookSettings(plan: WorkbookPlan) {
  return plan.sheets.map(({ name, columns, calculation }) => ({
    name, columns: columns.map(({ type, aggregate }) => ({ type, aggregate })), calculation,
  }));
}
export function lastWorkbookPlan(tables: string[][][], args?: string): WorkbookPlan | undefined {
  if (!args) return;
  try {
    const { workbook } = JSON.parse(args) as { workbook: ReturnType<typeof workbookSettings> };
    if (!Array.isArray(workbook) || tables.length !== workbook.length) return;
    const plan = { sheets: workbook.map(({ name, columns, calculation }, i) => ({
      name, columns: columns.map(({ type, aggregate }, j) => ({ header: tables[i][0][j], type, aggregate })), calculation,
    })) };
    planWorkbook(tables, plan);
    return plan;
  } catch { return; }
}

export function normalizeSheetName(title: string): string {
  const clean = Array.from(title, char => '\\/*?:[]'.includes(char) || char.charCodeAt(0) < 32 ? ' ' : char)
    .join('').trim().replace(/^'+|'+$/g, '').trim();
  // Legacy Excel enforces 31 UTF-16 units. Don't split an astral character.
  return clean.slice(0, 31).replace(/[\uD800-\uDBFF]$/, '').trimEnd().replace(/'+$/, '').trimEnd() || '数据';
}

export function defaultWorkbookPlan(tables: string[][][], title: string): WorkbookPlan {
  const base = normalizeSheetName(title);
  return { sheets: tables.map(([headers], index) => {
    const suffix = index ? ' ' + (index + 1) : '';
    const name = base.slice(0, 31 - suffix.length).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + suffix;
    return { name, columns: headers.map(header => ({ header, type: 'auto', aggregate: 'none' })) };
  }) };
}

const literal = (value: string): ExcelCell => ({ value, format: 'text' });
function convert(raw: string, type: ColumnType): ExcelCell {
  if (type === 'text' || !raw) return literal(raw);
  const value = raw.trim();
  if (!value || type === 'auto' && value !== raw) return literal(raw);
  if (type === 'date' || type === 'auto' && /^\d{4}-\d{2}-\d{2}(?:[ T]\d\d:\d\d(?::\d\d)?)?$/.test(value)) {
    const date = dateSerial(value);
    if (date !== undefined) return { value: date, format: /[ T]/.test(value) ? 'datetime' : 'date' };
    if (type === 'date') throw new Error('请使用有效的日期，如 2026-12-31 或 2026-12-31 14:30。');
  }
  if (type === 'auto' && !/^-?\d+(?:\.\d+)?$/.test(value)) return literal(raw);
  const pct = type === 'percent' && value.endsWith('%');
  let number = pct ? value.slice(0, -1).trim() : value;
  if (type === 'amount' && /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(number)) number = number.replace(/,/g, '');
  const n = exactExcelNumber(number);
  if (n === undefined) {
    if (type === 'auto') return literal(raw);
    throw new Error('需要有效数值，最多 15 位有效数字。含前导零的编号请设为文本。');
  }
  return { value: pct ? n / 100 : n, format: type === 'auto' ? 'number' : type };
}

function operand(cell: ExcelCell): number | undefined {
  if (cell.format === 'text' && !cell.value.trim()) return;
  if (cell.format === 'text' || cell.format === 'date' || cell.format === 'datetime') {
    throw new Error('存在文本、编号或日期，请选用数值列，或将该列改为对应的数值格式。');
  }
  return cell.value;
}

function checked(value: number) {
  if (!Number.isFinite(value) || Math.abs(value) > 9.99999999999999e307) throw new Error('计算结果超出 Excel 数值范围。');
  return Number(value.toPrecision(15));
}

// Build formulas solely from vetted column indices, operators and functions.
// Imported expressions, user labels and model output always remain literal text.
function calculate(row: ExcelCell[], number: number, spec: Calculation): ExcelCell {
  const left = operand(row[spec.left]), right = operand(row[spec.right]);
  if (left === undefined || right === undefined) return literal('');
  if (spec.operator === '/' && !right) throw new Error('除数不能为零，请更改算式或修正数据。');
  const value = spec.operator === '+' ? left + right : spec.operator === '-' ? left - right :
    spec.operator === '*' ? left * right : left / right;
  const formula = columnName(spec.left) + number + spec.operator + columnName(spec.right) + number;
  return { value: checked(value), format: spec.type, formula };
}

function summarize(rows: ExcelCell[][], column: ExcelColumn, index: number): ExcelCell {
  const op = column.aggregate;
  const values = rows.map(row => operand(row[index])).filter((n): n is number => n !== undefined);
  if (!values.length && op !== 'COUNT') throw new Error('没有可汇总的数值。');
  const sum = values.reduce((a, b) => a + b, 0);
  const value = op === 'COUNT' ? values.length : op === 'AVERAGE' ? sum / values.length :
    op === 'MAX' ? Math.max(...values) : op === 'MIN' ? Math.min(...values) : sum;
  const letter = columnName(index);
  const format = op !== 'COUNT' && (column.type === 'amount' || column.type === 'percent') ? column.type : 'number';
  return { value: checked(value), format, formula: op + '(' + letter + '2:' + letter + (rows.length + 1) + ')' };
}

const own = (map: object, key: unknown) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(map, key);
function at<T>(location: string, fn: () => T): T {
  try { return fn(); }
  catch (error) { throw new Error(location + ' · ' + (error instanceof Error ? error.message : '无法转换。')); }
}
export function planSheet(rows: string[][], plan: SheetPlan): PlannedSheet {
  const { columns, calculation, name } = plan;
  if (!name || name !== normalizeSheetName(name)) throw new Error('表名需为 1–31 个字符，不能包含 / \\ * ? : [ ]，两端不能有单引号。');
  if (columns.length !== rows[0].length || columns.some((c, i) => c.header !== rows[0][i])) throw new Error('表头或选中版本已变化，请重新设置。');
  if (calculation) {
    const { left, right, header, operator, type } = calculation;
    if (![left, right].every(n => Number.isInteger(n) && n >= 0 && n < columns.length) ||
        !own(operators, operator) || !['number', 'amount', 'percent'].includes(type)) throw new Error('计算列设置无效。');
    if (columns.length >= 12) throw new Error('添加计算列后不能超过 12 列。');
    if (!header.trim() || header !== header.trim() || header.length > 60 || /[\r\n\t]/.test(header) || rows[0].includes(header)) {
      throw new Error('请为计算列填写 1–60 字符且不重复的标题。');
    }
  }
  const all = calculation ? [...columns, calculation] : columns;
  for (const c of all) {
    if (!own(columnTypes, c.type) || !own(aggregateTypes, c.aggregate)) throw new Error('列类型或汇总方式无效。');
    if ((c.type === 'text' || c.type === 'date') && c.aggregate !== 'none') throw new Error('文本和日期列不参与数值汇总。');
  }
  let formulaCount = 0;
  const body = rows.slice(1).map((row, i) => {
    const number = i + 2;
    const cells = columns.map(({ type }, j) => at(columnName(j) + number, () => convert(row[j], type)));
    if (calculation) {
      const cell = at(columnName(columns.length) + number, () => calculate(cells, number, calculation));
      if (cell.format !== 'text') formulaCount++;
      cells.push(cell);
    }
    return cells;
  });
  const footer = all.some(c => c.aggregate !== 'none') ? all.map((c, j) => {
    if (c.aggregate === 'none') return literal(j ? '' : '汇总');
    formulaCount++;
    return at(columnName(j) + ' 列汇总', () => summarize(body, c, j));
  }) : undefined;
  return { name, headers: all.map(c => c.header), body, footer, formulaCount };
}

export function planWorkbook(tables: string[][][], plan: WorkbookPlan): PlannedSheet[] {
  if (!Array.isArray(plan.sheets) || !tables.length || tables.length !== plan.sheets.length || tables.length > 20) {
    throw new Error('工作表数量已变化，请重新选择版本。');
  }
  if (new Set(plan.sheets.map(sheet => sheet.name.trim().toLowerCase())).size !== tables.length) throw new Error('工作表名称不能重复。');
  return tables.map((table, i) => at('第 ' + (i + 1) + ' 张表', () => planSheet(table, plan.sheets[i])));
}
