import type JSZip from 'jszip';
import { columnName, normalizeSheetName, defaultWorkbookPlan, planWorkbook,
  type ExcelCell, type PlannedSheet, type WorkbookPlan } from './excelLayout';
export { columnName, normalizeSheetName } from './excelLayout';
import { displayValue, readDisplayFormats } from './excelValues';
import { readOfficeEntry, type ZipEntry } from './officeZip';
import { MAX_SOURCE_ROWS, checkChart, parseChartCsv, type ChartInput } from './chart';

const MAX_ARCHIVE_BYTES = 2_000_000;
const MAX_ENTRY_COUNT = 256;
const MAX_UNCOMPRESSED_BYTES = 12_000_000;
const MAX_XML_BYTES = 8_000_000;
const MAX_ROWS = MAX_SOURCE_ROWS + 1;
const MAX_INPUT_ROWS = MAX_SOURCE_ROWS + 1;
const MAX_COLUMNS = 12;
const MAX_CELL_CHARS = 2000;
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export interface ParsedWorkbookSheet { csv: string; sheetName: string }
export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function fail(message: string): never { throw new Error(message); }

function parseXml(source: string, expectedRoot: string): XMLDocument {
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(source)) fail('XLSX XML 不支持文档类型声明或实体。');
  const doc = new DOMParser().parseFromString(source, 'application/xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== expectedRoot) fail('XLSX 工作簿结构无效或 XML 已损坏。');
  return doc;
}

function descendants(node: XMLDocument | Element, localName: string): Element[] {
  return Array.from(node.getElementsByTagNameNS('*', localName));
}

function relationshipId(sheet: Element): string {
  for (const attribute of Array.from(sheet.attributes)) if (attribute.localName === 'id' && attribute.namespaceURI === REL_NS) return attribute.value;
  return '';
}

function relationshipTarget(target: string): string {
  if (!target || target.includes('\\') || /[?#%:]/.test(target)) fail('XLSX 关系路径无效。');
  const path = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
  const segments = path.split('/');
  if (segments[0] !== 'xl' || segments.some(segment => !segment || segment === '.' || segment === '..')) fail('XLSX 关系路径越出工作簿目录。');
  return path;
}

async function readText(zip: JSZip, path: string, budget: { used: number }, required = true): Promise<string | null> {
  const file = zip.file(path) as ZipEntry | null;
  if (!file) { if (required) fail(`XLSX 缺少必要条目：${path}`); return null; }
  const bytes = await readOfficeEntry(file, budget, MAX_XML_BYTES, MAX_UNCOMPRESSED_BYTES, 'XLSX');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return fail(`XLSX 条目不是有效 UTF-8：${path}`); }
}

function csvField(value: string): string { return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value; }

function columnIndex(reference: string): { row: number; column: number } {
  const match = /^([A-Z]{1,3})([1-9]\d*)$/i.exec(reference);
  if (!match) fail('XLSX 单元格地址无效。');
  let column = 0;
  for (const char of match[1].toUpperCase()) column = column * 26 + char.charCodeAt(0) - 64;
  if (column > 16384 || Number(match[2]) > 1048576) fail('XLSX 单元格地址超出工作表范围。');
  return { row: Number(match[2]), column: column - 1 };
}

function readSharedStrings(doc: XMLDocument): string[] {
  const items = descendants(doc, 'si');
  if (items.length > MAX_INPUT_ROWS * MAX_COLUMNS * 4) fail('XLSX 共享字符串数量超过限制。');
  return items.map(item => descendants(item, 't').map(text => text.textContent ?? '').join(''));
}

function cellValue(cell: Element, sharedStrings: string[], cached = false): string {
  const formula = Array.from(cell.children).some(child => child.localName === 'f');
  if (formula && cached && !Array.from(cell.children).some(child => child.localName === 'v' && child.textContent?.trim())) fail('公式没有缓存值，请先在表格软件中重新计算并保存。');
  if (formula && !cached) fail('选区包含公式。可选择读取上次保存的缓存值、留空后补填，或缩小选区。');
  const type = cell.getAttribute('t') ?? '';
  if (type === 'inlineStr') return descendants(cell, 't').map(text => text.textContent ?? '').join('');
  const value = Array.from(cell.children).find(child => child.localName === 'v')?.textContent ?? '';
  if (type === 's') {
    if (!/^\d+$/.test(value)) fail('XLSX 共享字符串索引无效。');
    const index = Number(value);
    if (!Number.isInteger(index) || index < 0 || index >= sharedStrings.length) fail('XLSX 共享字符串索引无效。');
    return sharedStrings[index];
  }
  if (type === 'e') fail('XLSX 包含错误值单元格，请先修正工作表。');
  if (type === 'b') return value === '1' ? 'TRUE' : value === '0' ? 'FALSE' : fail('XLSX 布尔值无效。');
  return value;
}

export interface SheetBounds { firstRow: number; firstColumn: number; lastRow: number; lastColumn: number }
export interface SheetDetails {
  range: string; header: number; rows: number; columns: number;
  formulaCount: number; blanked: string[]; percentCount: number;
}
export interface SheetSelection {
  sheetName?: string; range?: string; headerRow?: number;
  cached?: boolean; formulas?: 'reject' | 'cached' | 'blank'; rawNumbers?: boolean;
  onSheets?: (names: string[]) => void;
  onBounds?: (limits: SheetBounds) => void;
  onDetails?: (info: SheetDetails) => void;
}

function sheetBounds(rows: Element[]): SheetBounds {
  // A workbook's dimension may include thousands of unused styled cells.
  let firstRow = Infinity, firstColumn = Infinity, lastRow = 0, lastColumn = -1, previous = 0;
  for (const row of rows) {
    const number = row.hasAttribute('r') ? Number(row.getAttribute('r')) : previous + 1;
    if (!Number.isSafeInteger(number) || number < 1 || number > 1048576) fail('XLSX 工作表行号无效。');
    previous = number;
    let column = 0;
    for (const cell of Array.from(row.children)) {
      if (cell.localName !== 'c') continue;
      const col = cell.hasAttribute('r') ? columnIndex(cell.getAttribute('r')!).column : column;
      column = col + 1;
      if (!Array.from(cell.children).some(item => item.localName === 'f' ||
        (item.localName === 'v' || item.localName === 'is') && item.textContent)) continue;
      firstRow = Math.min(firstRow, number); lastRow = Math.max(lastRow, number);
      firstColumn = Math.min(firstColumn, col); lastColumn = Math.max(lastColumn, col);
    }
  }
  if (!lastRow) fail('所选工作表没有可读数据。');
  return { firstRow, firstColumn, lastRow, lastColumn };
}

export async function parseFirstXlsxSheet(data: ArrayBuffer | Uint8Array, options: SheetSelection = {}): Promise<ParsedWorkbookSheet> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (!bytes.length || bytes.byteLength > MAX_ARCHIVE_BYTES) fail('请选择不超过 2 MB 的非空 XLSX 文件。');
  const { default: JSZip } = await import('jszip');
  let zip: JSZip;
  try { zip = await JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false }); }
  catch { return fail('无法读取 XLSX 压缩包；请确认文件未加密且格式有效。'); }
  const entries = Object.values(zip.files) as ZipEntry[];
  if (!entries.length || entries.length > MAX_ENTRY_COUNT) fail('XLSX 条目数量超过限制。');
  let declaredSize = 0;
  for (const entry of entries) {
    if (entry.dir) continue;
    if (entry.unsafeOriginalName && entry.unsafeOriginalName !== entry.name) fail('XLSX 包含不安全路径。');
    if (entry.name.startsWith('/') || entry.name.split('/').some(segment => segment === '..' || segment === '.')) fail('XLSX 包含不安全路径。');
    const size = entry._data?.uncompressedSize, compressed = entry._data?.compressedSize;
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(compressed) || size! < 0 || compressed! < 0) fail('XLSX 压缩包目录无效。');
    declaredSize += size!;
    if (declaredSize > MAX_UNCOMPRESSED_BYTES || size! > MAX_XML_BYTES || size! > Math.max(100_000, compressed! * 1000)) fail('XLSX 解压内容超过安全大小限制。');
  }
  const budget = { used: 0 };
  const workbookText = await readText(zip, 'xl/workbook.xml', budget);
  const relationshipsText = await readText(zip, 'xl/_rels/workbook.xml.rels', budget);
  const workbook = parseXml(workbookText!, 'workbook'), relationships = parseXml(relationshipsText!, 'Relationships');
  const rels = new Map<string, { type: string; target: string }>();
  for (const rel of descendants(relationships, 'Relationship')) {
    const id = rel.getAttribute('Id'), type = rel.getAttribute('Type'), target = rel.getAttribute('Target');
    if (!id || !type || rels.has(id)) fail('XLSX 工作簿关系无效。');
    rels.set(id, { type, target: relationshipTarget(target) });
  }
  const sheets = descendants(workbook, 'sheet');
  const visible = sheets.filter(sheet => (sheet.getAttribute('state') ?? 'visible') === 'visible'
    && rels.get(relationshipId(sheet))?.type.endsWith('/worksheet'));
  options.onSheets?.(visible.map(sheet => sheet.getAttribute('name') ?? ''));
  const selected = options.sheetName ? visible.find(sheet => sheet.getAttribute('name') === options.sheetName) : visible[0];
  if (!selected) fail('没有可用的可见工作表，请重新选表。');
  const sheetRel = rels.get(relationshipId(selected));
  if (!sheetRel?.type.endsWith('/worksheet')) fail('选择的工作表关系无效。');
  const sheet = parseXml((await readText(zip, sheetRel.target, budget))!, 'worksheet');
  const sheetData = descendants(sheet, 'sheetData')[0];
  if (!sheetData) fail('XLSX 工作表没有表格数据。');
  const sheetRows = descendants(sheetData, 'row');
  const bounds = sheetBounds(sheetRows);
  options.onBounds?.(bounds);
  const range = options.range?.trim().replace(/\$/g, '').split(':').map(part => part.trim());
  if (range && options.range?.trim() && (range.length !== 2 || !range[0] || !range[1])) {
    fail('请输入矩形区域，例如 B4:D25。');
  }
  const a = range?.[0] ? columnIndex(range[0]) : {
    row: Math.max(options.headerRow ?? 0, bounds.firstRow), column: bounds.firstColumn,
  };
  const b = range?.[1] ? columnIndex(range[1]) : { row: bounds.lastRow, column: bounds.lastColumn };
  const header = options.headerRow ?? a.row;
  if (!Number.isInteger(header) || header <= 0 || header > a.row) fail('表头行不能在选区首行之后。');
  const firstData = header < a.row ? a.row : a.row + 1;
  if (b.row < firstData || b.column <= a.column || b.row - firstData >= MAX_SOURCE_ROWS ||
    b.column - a.column >= MAX_COLUMNS || b.column >= 16384 || b.row > 1048576) {
    fail('需要表头和数据，最多 2000 条数据、12 列。可缩小选区并单独指定表头行。');
  }
  for (const merge of descendants(sheet, 'mergeCell')) {
    const addresses = (merge.getAttribute('ref') ?? '').split(':');
    const from = columnIndex(addresses[0]), to = addresses[1] ? columnIndex(addresses[1]) : from;
    if (from.column <= b.column && to.column >= a.column &&
       (from.row <= header && to.row >= header || from.row <= b.row && to.row >= firstData)) {
      fail('所选区域包含合并单元格 ' + addresses.join(':') + '，请避开合并区域或在原表中取消合并。');
    }
  }
  const sharedRel = [...rels.values()].find(rel => rel.type.endsWith('/sharedStrings'));
  const sharedText = sharedRel ? await readText(zip, sharedRel.target, budget, false) : null;
  const sharedStrings = sharedText ? readSharedStrings(parseXml(sharedText, 'sst')) : [];
  const stylesRel = [...rels.values()].find(rel => rel.type.endsWith('/styles'));
  const stylesText = stylesRel ? await readText(zip, stylesRel.target, budget, false) : null;
  const formats = readDisplayFormats(stylesText ? parseXml(stylesText, 'styleSheet') : undefined);
  const use1904 = ['1', 'true'].includes(descendants(workbook, 'workbookPr')[0]?.getAttribute('date1904') ?? '');
  const policy = options.formulas ?? (options.cached ? 'cached' : 'reject');
  if (!['reject', 'cached', 'blank'].includes(policy)) fail('请选择有效的公式处理方式。');
  let formulaCount = 0, percentCount = 0, nextRow = 0, textLength = 0;
  const rows = new Map<number, string[]>();
  const blanked: string[] = [];
  for (const row of sheetRows) {
    const absoluteRow = row.hasAttribute('r') ? Number(row.getAttribute('r')) : nextRow + 1;
    nextRow = absoluteRow;
    if (absoluteRow !== header && (absoluteRow < firstData || absoluteRow > b.row)) continue;
    const rowNumber = absoluteRow === header ? 1 : absoluteRow - firstData + 2;
    if (!Number.isInteger(rowNumber) || rows.has(rowNumber)) fail('XLSX 工作表含重复或无效的行。');
    const values: string[] = [];
    let nextColumn = 0;
    for (const cell of Array.from(row.children).filter(child => child.localName === 'c')) {
      const address = cell.hasAttribute('r') ? columnIndex(cell.getAttribute('r')!) : { row: absoluteRow, column: nextColumn };
      nextColumn = address.column + 1;
      if (address.column < a.column || address.column > b.column) continue;
      const index = address.column - a.column;
      if (address.row !== absoluteRow || values[index] !== undefined) fail('XLSX 单元格地址重复或与行不符。');
      const label = columnName(address.column) + absoluteRow;
      const formula = Array.from(cell.children).some(child => child.localName === 'f');
      if (formula) formulaCount++;
      if (formula && policy === 'blank') {
        values[index] = '';
        if (blanked.length < 10) blanked.push(label);
        continue;
      }
      const format = formats[Number(cell.getAttribute('s'))];
      const numeric = !cell.hasAttribute('t') || cell.getAttribute('t') === 'n';
      if (numeric && format === 'percent') percentCount++;
      let value: string;
      try {
        value = cellValue(cell, sharedStrings, policy === 'cached');
        if (numeric && !options.rawNumbers) value = displayValue(value, format, use1904);
      } catch (e) {
        fail(label + ' · ' + (e instanceof Error ? e.message : '无法读取单元格。'));
      }
      if (value.length > MAX_CELL_CHARS) fail(label + ' 单元格最多 2000 个字符。');
      textLength += value.length;
      if (textLength > 100_000) fail('选区超过 100000 字符，请缩小范围。');
      values[index] = value;
    }
    rows.set(rowNumber, values);
  }
  const maxRow = Math.max(...rows.keys());
  if (maxRow < 2 || !rows.has(1)) fail('选区缺少表头或数据，请检查行号。');
  const maxColumn = b.column - a.column + 1;
  const csv = Array.from({ length: maxRow }, (_, index) => {
    const values = rows.get(index + 1) ?? [];
    return Array.from({ length: maxColumn }, (_, column) => csvField(values[column] ?? '')).join(',');
  }).join('\n');
  if (csv.length > 100_000) fail('XLSX 转换后的表格超过 100000 个字符。');
  parseChartCsv(csv, true);
  options.onDetails?.({
    range: columnName(a.column) + a.row + ':' + columnName(b.column) + b.row,
    header, formulaCount, blanked, percentCount, rows: maxRow - 1, columns: maxColumn,
  });
  return { csv, sheetName: selected.getAttribute('name')?.slice(0, 100) || 'Sheet1' };
}

function xmlText(value: string): string {
  if (Array.from(value).some(char => {
    const code = char.codePointAt(0)!;
    return !(code === 9 || code === 10 || code === 13 || code >= 0x20 && code <= 0xd7ff || code >= 0xe000 && code <= 0xfffd || code >= 0x10000 && code <= 0x10ffff);
  })) throw new Error('XLSX 文本包含 XML 不支持的字符。');
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\r/g, '&#13;');
}

export async function exportChartXlsx(input: ChartInput): Promise<Uint8Array> {
  checkChart(input);
  const data = parseChartCsv(input.csv), numericColumns = new Set([...(input.valueColumns ?? [input.valueColumn]), ...(input.chartType === 'scatter' ? [input.categoryColumn] : [])]);
  const rows = [data.headers, ...data.rows];
  const sheetRows = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
    const reference = `${columnName(columnIndex)}${rowIndex + 1}`;
    if (rowIndex > 0 && numericColumns.has(columnIndex)) return `<c r="${reference}"><v>${Number(value)}</v></c>`;
    return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${xmlText(value)}</t></is></c>`;
  }).join('')}</row>`).join('');
  const zipModule = await import('jszip'), zip = new zipModule.default();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlText(normalizeSheetName(input.title))}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  zip.file('xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}

export const XLSX_DOCUMENT_CONVERTER_VERSION = 'markdown-xlsx/3';

function displayWidth(value: string): number {
  return Array.from(value).reduce((width, char) => width + (/[\u2e80-\u9fff\uff01-\uff60]/.test(char) ? 2 : 1), 0);
}

function spreadsheetCell(cell: ExcelCell, reference: string, rowStyle: number): string {
  if (cell.format === 'text') {
    return `<c r="${reference}" s="${rowStyle}" t="inlineStr"><is><t xml:space="preserve">${xmlText(cell.value)}</t></is></c>`;
  }
  const format = { number: 4, date: 6, datetime: 8, amount: 10, percent: 12 }[cell.format];
  const style = rowStyle === 14 ? (cell.format === 'amount' ? 16 : cell.format === 'percent' ? 17 : 15) : format + rowStyle - 2;
  const formula = cell.formula ? `<f>${xmlText(cell.formula)}</f>` : '';
  return `<c r="${reference}" s="${style}">${formula}<v>${cell.value}</v></c>`;
}

function worksheetRows(sheet: PlannedSheet): string {
  const header: ExcelCell[] = sheet.headers.map(value => ({ value, format: 'text' }));
  const rows = [header, ...sheet.body];
  if (sheet.footer) rows.push(sheet.footer);
  return rows.map((row, rowIndex) => {
    const style = rowIndex === 0 ? 1 : row === sheet.footer ? 14 : rowIndex % 2 === 0 ? 3 : 2;
    const cells = row.map((cell, col) => spreadsheetCell(cell, columnName(col) + (rowIndex + 1), style)).join('');
    return `<row r="${rowIndex + 1}" ht="20" customHeight="1">${cells}</row>`;
  }).join('');
}

function workbookStyles(): string {
  const style = (format: number, fill: number, bold = false, text = false) =>
    `<xf numFmtId="${format}" fontId="${bold ? 1 : 0}" fillId="${fill}" borderId="1" xfId="0" applyNumberFormat="1" applyAlignment="1" applyFill="1" applyFont="1"><alignment vertical="center" ${text ? 'wrapText="1"' : 'horizontal="right"'}/></xf>`;
  const styles = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>', style(0, 2, true, true),
    style(0, 0, false, true), style(0, 3, false, true),
    ...[0,164,165,4,10].flatMap(format => [style(format, 0), style(format, 3)]),
    style(0, 2, true, true), style(0, 2, true), style(4, 2, true), style(10, 2, true)];
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm:ss"/></numFmts>'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/><color rgb="FF25333A"/></font><font><b/><sz val="11"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font></fonts>'
    + '<fills count="4"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF187A72"/><bgColor indexed="64"/></patternFill></fill><fill><patternFill patternType="solid"><fgColor rgb="FFF0F5F4"/><bgColor indexed="64"/></patternFill></fill></fills>'
    + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color rgb="FFD9E2DF"/></left><right style="thin"><color rgb="FFD9E2DF"/></right><top style="thin"><color rgb="FFD9E2DF"/></top><bottom style="thin"><color rgb="FFD9E2DF"/></bottom><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="' + styles.length + '">' + styles.join('') + '</cellXfs>'
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
}

function addMarkdownWorkbook(zip: JSZip, tables: PlannedSheet[]): void {
  const overrides = tables.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  const entries = tables.map(({ name }, i) => {
    return `<sheet name="${xmlText(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
  }).join('');
  const links = tables.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('');
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + overrides + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${entries}</sheets><calcPr calcId="0" calcMode="auto" fullCalcOnLoad="1"/></workbook>`);
  zip.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + links + '<Relationship Id="styles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  zip.file('xl/styles.xml', workbookStyles());
  tables.forEach((sheet, i) => {
    const lastColumn = columnName(sheet.headers.length - 1), lastRow = sheet.body.length + 1;
    const columns = sheet.headers.map((header, index) => {
      const width = Math.min(48, Math.max(12, displayWidth(header) + 3, ...sheet.body.map(row => {
        const cell = row[index];
        return cell.format === 'datetime' ? 23 : cell.format === 'date' ? 15
          : displayWidth(String(cell.value)) + (cell.format === 'amount' || cell.format === 'percent' ? 9 : 3);
      })));
      return `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`;
    }).join('');
    zip.file(`xl/worksheets/sheet${i+1}.xml`, `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:${lastColumn}${lastRow + (sheet.footer ? 1 : 0)}"/><sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="1" topLeftCell="B2" activePane="bottomRight" state="frozen"/><selection pane="bottomRight" activeCell="B2" sqref="B2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="20"/><cols>${columns}</cols><sheetData>${worksheetRows(sheet)}</sheetData><autoFilter ref="A1:${lastColumn}${lastRow}"/><pageMargins left="0.3" right="0.3" top="0.5" bottom="0.5" header="0.2" footer="0.2"/></worksheet>`);
  });
}

// Accept the conventional GFM form with or without outer pipes. A row
// without a frame can start a table only if a delimiter row follows it.
function markdownCells(line: string) {
  const cells: string[] = [];
  let text = '', trailing = false;
  const push = () => { cells.push(text.trim().replace(/<br\s*\/?\s*>/gi, '\n')); text = ''; };
  for (let i = line.startsWith('|') ? 1 : 0; i < line.length; i++) {
    trailing = false;
    const char = line[i];
    if (char === '\\' && line[i + 1] === '|') { text += '|'; i++; }
    else if (char === '\\' && line[i + 1] === '\\') { text += '\\\\'; i++; }
    else if (char === '|') { push(); trailing = true; }
    else text += char;
    if (cells.length > MAX_COLUMNS) break;
  }
  if (!trailing) push();
  return cells;
}

function readTables(content: string, firstOnly: boolean) {
  if (!content.trim() || content.length > 1_000_000 || content.includes('\0')) fail('工作簿内容为空或超过限制。');
  const lines = content.split(/\r?\n/).map(line => line.trim());
  const tables: string[][][] = [];
  for (let i = 0; i < lines.length - 1; i++) {
    if (!lines[i].includes('|') || !lines[i + 1].includes('|')) continue;
    const headers = markdownCells(lines[i]), next = markdownCells(lines[i + 1]);
    const delimiter = next.length && next.every(c => /^:?-+:?$/.test(c));
    if (!delimiter && !(lines[i].startsWith('|') && lines[i].endsWith('|')
        && lines[i + 1].startsWith('|') && lines[i + 1].endsWith('|'))) continue;
    if (delimiter && next.length !== headers.length) fail('表头与分隔行的列数不一致。');
    if (tables.length >= 20) fail('工作簿最多支持 20 张工作表，请分批导出。');
    const rows = [headers];
    if (delimiter) i++;
    while (i + 1 < lines.length && lines[i + 1].includes('|')) {
      const row = markdownCells(lines[++i]);
      if (row.length !== headers.length || rows.length >= MAX_ROWS || headers.length > MAX_COLUMNS) {
        fail('导出表格需要至少一行数据，最多 2000 行、12 列，且各行列数一致。');
      }
      rows.push(row);
    }
    if (rows.length < 2 || !headers.length) fail('导出表格需要至少一行数据。');
    if (rows.some(row => row.some(cell => cell.length > MAX_CELL_CHARS))) fail('工作簿单元格最多 2000 个字符。');
    tables.push(rows);
    if (firstOnly) break;
  }
  if (!tables.length) fail('Markdown 中没有可导出的表格；请让模型至少生成一张含表头和数据行的表格。');
  return tables;
}

export function markdownTableRows(content: string): string[][] {
  return readTables(content, true)[0];
}

export function csvTable(csv: string) {
  const { headers, rows } = parseChartCsv(csv, true);
  return [headers, ...rows];
}

export async function exportCsvXlsx(csv: string, title: string, plan?: WorkbookPlan): Promise<Uint8Array> {
  return writeWorkbook([csvTable(csv)], title, plan);
}

export function workbookTables(content: string): string[][][] {
  const tables = readTables(content, false);
  if (tables.reduce((count, table) => count + table.length * table[0].length, 0) > 120000) fail('工作簿超过 12 万个单元格，请分批导出。');
  return tables;
}

export async function exportMarkdownTableXlsx(content: string, title: string, plan?: WorkbookPlan): Promise<Uint8Array> {
  return writeWorkbook(workbookTables(content), title, plan);
}

async function writeWorkbook(tables: string[][][], title: string, plan?: WorkbookPlan): Promise<Uint8Array> {
  const zipModule = await import('jszip'), zip = new zipModule.default();
  addMarkdownWorkbook(zip, planWorkbook(tables, plan ?? defaultWorkbookPlan(tables, title)));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } });
}
