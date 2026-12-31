import type JSZip from 'jszip';
import type { OfficeOriginal, TemplateFormat, WorkImage } from '@/types/workbench';
import { decodeBase64, encodeBase64 } from '@/services/binaryBase64';
import { MAX_TEMPLATE_BYTES, validNumber, type FieldType, type TemplateField } from './templateFields';
import { readOfficeEntry, type ZipEntry } from './officeZip';
import { dateSerial } from './excelValues';
import { dateStyleWriter } from './excelTemplateDates';
import { workflowPicture } from './workflowPicture';

const main = { docx: 'word/document.xml', pptx: 'ppt/presentation.xml', xlsx: 'xl/workbook.xml' };
export const templateMime = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const maxPackage = 160 * 1024 * 1024, maxXml = 24 * 1024 * 1024;
const all = (node: Element | XMLDocument, name: string) => Array.from(node.getElementsByTagNameNS('*', name));
const child = (node: Element, name: string) => Array.from(node.children).find(e => e.localName === name);
const attribute = (node: Element, name: string) => Array.from(node.attributes).find(a => a.localName === name && a.namespaceURI?.endsWith('/relationships'));
const relationFile = (path: string) => path.replace(/[^/]+$/, '_rels/$&.rels');
function checkPath(entry: ZipEntry) {
  if (entry.unsafeOriginalName && entry.unsafeOriginalName !== entry.name || /(^\/|\\|:|(?:^|\/)\.{1,2}(?:\/|$))/.test(entry.name)) throw new Error('模板内的路径无效。');
  if (/vbaProject\.bin|\/activeX\/|^_xmlsignatures\//i.test(entry.name)) throw new Error('请提供不含宏、ActiveX 或数字签名的模板副本。');
}
async function openPackage(original: OfficeOriginal) {
  const { default: Zip } = await import('jszip');
  let zip: JSZip;
  try { zip = await Zip.loadAsync(decodeBase64(original.source), { createFolders: false }); }
  catch { throw new Error('无法读取模板，请确认它是未加密的 Office 文件。'); }
  const entries = Object.values(zip.files) as ZipEntry[];
  if (entries.length > 4096) throw new Error('模板包含过多部件，请拆分后导入。');
  let total = 0;
  for (const entry of entries) {
    checkPath(entry);
    if (entry.dir) continue;
    const size = entry._data?.uncompressedSize;
    if (!Number.isSafeInteger(size) || size! < 0 || (total += size!) > maxPackage) throw new Error('模板解压后超过 160 MiB 或目录损坏。');
  }
  const cache = new Map<string, XMLDocument>(), budget = { used: 0 };
  async function xml(path: string) {
    const known = cache.get(path);
    if (known) return known;
    const file = zip.file(path) as ZipEntry | null;
    if (!file) throw new Error('模板缺少必要部件：' + path);
    const bytes = await readOfficeEntry(file, budget, maxXml, 64 * 1024 * 1024, '模板 XML');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(source)) throw new Error('模板 XML 含不支持的声明。');
    const tree = new DOMParser().parseFromString(source, 'application/xml');
    if (all(tree, 'parsererror').length) throw new Error('无法解析模板部件：' + path);
    cache.set(path, tree);
    return tree;
  }
  const types = await xml('[Content_Types].xml'), primary = main[original.format];
  if (!all(types, 'Override').some(t => t.getAttribute('PartName') === '/' + primary && t.getAttribute('ContentType') === templateMime[original.format] + '.main+xml')) {
    throw new Error('模板内容与所选格式不一致，请用 Office 另存为对应的 DOCX、PPTX 或 XLSX。');
  }
  return { zip, xml, types, primary, cache };
}
type Package = Awaited<ReturnType<typeof openPackage>>;

// Split only the runs touched by a replacement. Line breaks in Office paragraphs
// need explicit elements, while Excel uses a literal LF in the string.
function writeRun(run: Element, text: string, format: TemplateFormat) {
  const write = (node: Element, part: string) => {
    node.textContent = part;
    if (/^\s|\s$/.test(part)) node.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve');
  };
  const parts = format === 'xlsx' ? [text] : text.split(/\r\n?|\n/);
  write(run, parts[0]);
  let after = format === 'pptx' ? run.parentElement! : run;
  for (const part of parts.slice(1)) {
    const br = run.ownerDocument.createElementNS(run.namespaceURI, (run.prefix ? run.prefix + ':' : '') + 'br');
    const next = (format === 'pptx' ? run.parentElement! : run).cloneNode(true) as Element;
    write(format === 'pptx' ? child(next, 't')! : next, part);
    after.after(br, next); after = next;
  }
}
function matches(nodes: Element[], spreadsheet = false) {
  const text = nodes.map(n => n.textContent ?? '').join('');
  const slots = [...text.matchAll(/\{\{([^{}\r\n]{1,100})\}\}/gu)].map(hit => {
    const key = hit[1].trim();
    const type: FieldType = /^数字[:：]/.test(key) ? 'number' : spreadsheet && /^日期[:：]/.test(key) ? 'date' : 'text';
    const name = (type === 'text' ? key : key.slice(3)).trim();
    if (!name || name.length > 100) throw new Error('字段名应为 1 至 100 个字符。');
    if (/^图片[:：]/.test(key)) throw new Error('请将 ' + hit[0] + ' 放在已有图片的替代文字或图片名称中。');
    return { name, type, start: hit.index!, end: hit.index! + hit[0].length };
  });
  return { text, nodes, slots };
}
type TextGroup = ReturnType<typeof matches>;
function replaceGroup({ nodes, slots }: TextGroup, values: Map<string, string>, format: TemplateFormat) {
  const content = nodes.map(node => node.textContent ?? '');
  let offset = 0;
  const ends = content.map(s => offset += s.length);
  let last = ends.length - 1;
  // Work backwards against the original offsets; inserted braces stay literal.
  for (let i = slots.length - 1; i >= 0; i--) {
    const { name, start, end } = slots[i], value = values.get(name);
    if (!value?.trim()) continue;
    while (last && ends[last - 1] >= end) last--;
    const tail = content[last].slice(end - (ends[last - 1] ?? 0));
    while (last && ends[last - 1] > start) content[last--] = '';
    content[last] = content[last].slice(0, start - (ends[last - 1] ?? 0)) + value + tail;
  }
  if (format === 'xlsx' && content.reduce((n, s) => n + s.length, 0) > 32767) throw new Error('填充后单元格超出 Excel 字数上限，请缩短文字。');
  nodes.forEach((node, i) => { if (node.textContent !== content[i]) writeRun(node, content[i], format); });
}
function paragraphGroups(p: Element, format: TemplateFormat) {
  const groups: TextGroup[] = [];
  let nodes: Element[] = [];
  function flush() { if (nodes.length) groups.push(matches(nodes)); nodes = []; }
  for (const el of all(p, '*')) {
    if (!['br','tab','t','cr','fldChar','fld'].includes(el.localName) || el.namespaceURI !== p.namespaceURI) continue;
    let parent = el.parentElement;
    while (parent && parent.localName !== 'p') parent = parent.parentElement;
    if (parent !== p) continue;
    if (el.localName === 't' && el.parentElement?.localName === 'r' && (format !== 'docx' || !el.parentElement.closest('del'))) nodes.push(el);
    else flush();
  }
  flush(); return groups;
}

function pictures(tree: XMLDocument) {
  return all(tree, 'blip').flatMap(blip => {
    let box = blip.parentElement;
    while (box && !['pic', 'sp', 'inline', 'anchor'].includes(box.localName)) box = box.parentElement;
    if (!box) return [];
    const meta = all(box, 'cNvPr');
    for (let parent = box.parentElement; parent; parent = parent.parentElement) {
      if (['inline','anchor'].includes(parent.localName)) { meta.push(...all(parent, 'docPr')); break; }
    }
    for (const item of meta) for (const attr of ['descr','title','name']) {
      const hit = item.getAttribute(attr)?.trim().match(/^\{\{\s*图片[:：]([^{}\r\n]{1,100})\}\}$/u);
      if (!hit?.[1].trim()) continue;
      const embed = attribute(blip, 'embed');
      if (!embed || attribute(blip, 'link') || all(blip,'svgBlip').length) throw new Error('请用嵌入的 PNG 或 JPEG 作为图片占位：' + hit[1]);
      return [{ name: hit[1].trim(), embed, meta }];
    }
    return [];
  });
}
async function addMedia(pkg: Package, image: WorkImage, signal: AbortSignal) {
  const source = image.mimeType === 'image/webp' ? (await workflowPicture(image, signal)).image : image;
  const ext = source.mimeType === 'image/jpeg' ? '.jpg' : '.png';
  const target = '/' + pkg.primary.split('/')[0] + '/media/fill-' + crypto.randomUUID() + ext;
  pkg.zip.file(target.slice(1), decodeBase64(source.dataUrl.split(',')[1]), { compression: 'STORE' });
  const entry = pkg.types.createElementNS(pkg.types.documentElement.namespaceURI, 'Override');
  entry.setAttribute('PartName', target); entry.setAttribute('ContentType', source.mimeType);
  pkg.types.documentElement.appendChild(entry);
  return target;
}
async function bindPicture(pkg: Package, path: string, picture: ReturnType<typeof pictures>[number], target: string) {
  const rels = await pkg.xml(relationFile(path));
  const old = all(rels, 'Relationship').find(r => r.getAttribute('Id') === picture.embed.value);
  if (!old || old.getAttribute('TargetMode') === 'External' || !old.getAttribute('Type')?.endsWith('/image')) throw new Error('图片引用无效：' + picture.name);
  const next = old.cloneNode(false) as Element, id = 'rFill' + crypto.randomUUID();
  next.setAttribute('Id', id); next.setAttribute('Target', target);
  rels.documentElement.appendChild(next); picture.embed.value = id;
  for (const item of picture.meta) for (const attr of ['descr', 'title', 'name']) {
    if (/^\s*\{\{\s*图片[:：]/.test(item.getAttribute(attr) ?? '')) item.setAttribute(attr, picture.name);
  }
}

async function orderedParts(pkg: Package, format: TemplateFormat) {
  const root = await pkg.xml(pkg.primary);
  if (format === 'docx') return [{ path: pkg.primary, label: '正文' }, ...Object.keys(pkg.zip.files)
    .filter(p => /^word\/(header|footer)\d*\.xml$/i.test(p)).map(path => ({ path, label: (/header/i.test(path) ? '页眉 ' : '页脚 ') + (path.match(/\d+/)?.[0] ?? '1') }))];
  const rels = await pkg.xml(relationFile(pkg.primary));
  const targets = new Map(all(rels, 'Relationship').filter(r => r.getAttribute('TargetMode') !== 'External')
    .map(r => [r.getAttribute('Id'), r.getAttribute('Target')]));
  const slides = format === 'pptx';
  const parts = all(root, slides ? 'sldId' : 'sheet').flatMap((node, i) => {
    const target = targets.get(attribute(node, 'id')?.value ?? '');
    if (!target) throw new Error('模板缺少页面或工作表关系。');
    const path = target.startsWith('/') ? target.slice(1) : pkg.primary.split('/')[0] + '/' + target.replace(/^\.\//, '');
    if (!slides && /^xl\/(?:chartsheets|dialogsheets)\//.test(path)) return [];
    if (!(slides ? /^ppt\/slides\/[^/]+\.xml$/ : /^xl\/worksheets\/[^/]+\.xml$/).test(path)) throw new Error('无法定位模板页面或工作表。');
    return [{ path, label: slides ? '第 ' + (i + 1) + ' 页' : node.getAttribute('name') || '表 ' + (i + 1) }];
  });
  if (!slides) for (const path of Object.keys(pkg.zip.files).filter(p => /^xl\/drawings\/drawing\d+\.xml$/i.test(p))) {
    parts.push({ path, label: '绘图 ' + path.match(/\d+/)?.[0] });
  }
  return parts;
}
interface Fill { values: Map<string,string>; images: Map<string,WorkImage>; signal: AbortSignal }
async function processTemplate(original: OfficeOriginal, fill?: Fill) {
  const pkg = await openPackage(original), format = original.format;
  const fields = new Map<string, TemplateField>(), changed = new Set<string>(), media = new Map<string, string>();
  let count = 0, added = 0, formula = false;
  const use1904 = format === 'xlsx' && ['true', '1'].includes(all(await pkg.xml(pkg.primary), 'workbookPr')[0]?.getAttribute('date1904') ?? '');
  let applyDate: Awaited<ReturnType<typeof dateStyleWriter>> | undefined;
  function record(name: string, type: FieldType, place: string) {
    const field = fields.get(name) ?? { name, type, places: [] as string[], count: 0 };
    if (field.type !== type) throw new Error('同名字段不能同时用作不同类型：' + name);
    if (!field.places.includes(place)) field.places.push(place);
    field.count++; fields.set(name, field);
    if (++count > 10000 || fields.size > 500) throw new Error('模板超过 500 个字段或 10000 处引用，请拆分后再填。');
  }
  function visit(group: TextGroup, place: string) {
    let filled = false;
    for (const slot of group.slots) {
      if (slot.type !== 'text' && (format !== 'xlsx' || slot.start !== 0 || slot.end !== group.text.length)) throw new Error((slot.type === 'date' ? '日期' : '数字') + '占位符仅用于 Excel 整个单元格：' + slot.name);
      record(slot.name, slot.type, place);
      const value = fill?.values.get(slot.name);
      if (!value?.trim()) continue;
      if (value.length > 32000 || /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u.test(value)) throw new Error('内容过长或含不支持的字符：' + slot.name);
      if (slot.type === 'date' && dateSerial(value.trim(), use1904) === undefined) throw new Error('请填写有效日期，年份不得早于 ' + (use1904 ? '1904' : '1900') + '：' + slot.name);
      if (slot.type === 'number' && !validNumber(value)) throw new Error('请输入有效数字，最多 15 位有效数字：' + slot.name);
      if ((added += value.length) > 8_000_000) throw new Error('填充后内容过长，请缩短重复字段。');
      filled = true;
    }
    return filled;
  }
  const sharedPath = 'xl/sharedStrings.xml';
  const strings = (container: Element) => matches(all(container, 't').filter(n => ['r', 'is', 'si'].includes(n.parentElement?.localName ?? '')), true);
  const shared = format === 'xlsx' && pkg.zip.file(sharedPath) ? all(await pkg.xml(sharedPath), 'si').map(strings) : [];
  const replaceShared = new Set<TextGroup>();
  for (const { path, label } of await orderedParts(pkg, format)) {
    fill?.signal.throwIfAborted();
    const tree = await pkg.xml(path);
    if (path.startsWith('xl/worksheets/')) {
      for (const cell of all(tree, 'c')) {
        if (child(cell, 'f')) { formula = true; continue; }
        const type = cell.getAttribute('t'), value = child(cell, 'v'), inline = child(cell, 'is');
        const group = type === 's' && value ? shared[Number(value.textContent)] : type === 'inlineStr' && inline ? strings(inline) : undefined;
        if (!group || !visit(group, label + ' · ' + (cell.getAttribute('r') ?? '单元格')) || !fill) continue;
        if (group.slots[0].type !== 'text') {
          const slot = group.slots[0], text = fill.values.get(slot.name)!.trim();
          if (slot.type === 'date') {
            applyDate ??= await dateStyleWriter(pkg, changed);
            applyDate(cell, /[ T]/.test(text));
          }
          inline?.remove();
          const v = value ?? tree.createElementNS(cell.namespaceURI, (cell.prefix ? cell.prefix + ':' : '') + 'v');
          if (!value) cell.prepend(v);
          cell.setAttribute('t', 'n'); v.textContent = String(slot.type === 'date' ? dateSerial(text, use1904) : Number(text));
          changed.add(path);
        } else if (type === 's') replaceShared.add(group);
        else { replaceGroup(group, fill.values, format); changed.add(path); }
      }
    } else if (format !== 'xlsx') {
      let paragraph = 0;
      for (const p of all(tree, 'p')) {
        paragraph++;
        for (const group of paragraphGroups(p, format)) if (visit(group, format === 'docx' ? label + ' · 段落 ' + paragraph : label) && fill) {
          replaceGroup(group, fill.values, format); changed.add(path);
        }
      }
    }
    for (const pic of pictures(tree)) {
      record(pic.name, 'image', label);
      const image = fill?.images.get(pic.name);
      if (!fill || !image) continue;
      if (!media.has(pic.name)) media.set(pic.name, await addMedia(pkg, image, fill.signal));
      await bindPicture(pkg, path, pic, media.get(pic.name)!);
      changed.add(path); changed.add(relationFile(path)); changed.add('[Content_Types].xml');
    }
  }
  if (!fields.size) throw new Error('没有找到可填写的位置。请在文字中加上 {{项目名称}}，或在图片的替代文字中写入 {{图片:封面}} 后再导入。');
  if (!fill) return { fields: [...fields.values()], formula, use1904 };
  if (replaceShared.size) {
    for (const group of replaceShared) replaceGroup(group, fill.values, format);
    changed.add(sharedPath);
  }
  if (!changed.size) throw new Error('请至少填写一个字段或替换一张图片。');
  if (formula) {
    const book = await pkg.xml(pkg.primary), root = book.documentElement;
    let calc = child(root, 'calcPr');
    if (!calc) {
      calc = book.createElementNS(root.namespaceURI, (root.prefix ? root.prefix + ':' : '') + 'calcPr');
      const next = Array.from(root.children).find(c => ['oleSize','customWorkbookViews','pivotCaches','smartTagPr','smartTagTypes','webPublishing','fileRecoveryPr','webPublishObjects','extLst'].includes(c.localName));
      root.insertBefore(calc, next ?? null);
    }
    calc.setAttribute('fullCalcOnLoad','1'); changed.add(pkg.primary);
    for (const [path, sheet] of pkg.cache) if (path.startsWith('xl/worksheets/')) {
      for (const cell of all(sheet, 'c')) if (child(cell, 'f') && child(cell, 'v')) { child(cell,'v')!.remove(); changed.add(path); }
    }
  }
  const serializer = new XMLSerializer();
  for (const path of changed) pkg.zip.file(path, serializer.serializeToString(pkg.cache.get(path)!));
  fill.signal.throwIfAborted();
  const output = await pkg.zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 4 } });
  fill.signal.throwIfAborted();
  return { fields: [...fields.values()], formula, use1904, output };
}
export async function readTemplate(file: File, format: TemplateFormat): Promise<OfficeOriginal> {
  if (!file.name.toLowerCase().endsWith('.' + format)) throw new Error('请选择 .' + format + ' 模板，或先更改输出类型。');
  if (file.size < 1 || file.size > MAX_TEMPLATE_BYTES) throw new Error('请选择不超过 32 MiB 的非空模板。');
  return { name: file.name, format, source: encodeBase64(new Uint8Array(await file.arrayBuffer())), bytes: file.size };
}
// Opening a validated import and switching between tasks should not decompress
// their packages again. Keep the compact field list only, never a mutable DOM.
const plans = new WeakMap<OfficeOriginal, Promise<{ fields: TemplateField[]; formula: boolean; use1904: boolean }>>();
export function inspectTemplate(original: OfficeOriginal) {
  const known = plans.get(original);
  if (known) return known;
  const plan = processTemplate(original).then(({ fields, formula, use1904 }) => ({ fields, formula, use1904 }));
  plans.set(original, plan);
  return plan;
}
export async function fillTemplate(original: OfficeOriginal, values: Map<string,string>, images: Map<string,WorkImage>, signal: AbortSignal) {
  const { output } = await processTemplate(original, { values, images, signal });
  return output!;
}
