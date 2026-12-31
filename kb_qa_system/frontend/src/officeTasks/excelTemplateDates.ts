import { readDisplayFormats } from './excelValues';

type WorkbookPackage = {
  primary: string; types: XMLDocument; cache: Map<string, XMLDocument>;
  xml: (path: string) => Promise<XMLDocument>;
};
const relationship = 'xl/_rels/workbook.xml.rels';
const styleType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml';
const child = (root: Element, name: string) => Array.from(root.children).find(n => n.localName === name);
const create = (root: Element, name: string) =>
  root.ownerDocument.createElementNS(root.namespaceURI, (root.prefix ? root.prefix + ':' : '') + name);

// Some minimal XLSX producers do not include a stylesheet. Attach a new one
// only when a date is actually filled. Leave every existing style index intact.
async function stylesheet(pkg: WorkbookPackage, changed: Set<string>) {
  const rels = (await pkg.xml(relationship)).documentElement;
  const links = Array.from(rels.children);
  const old = links.find(link => link.getAttribute('Type')?.endsWith('/styles'));
  if (old) {
    const target = old.getAttribute('Target') ?? '';
    const path = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    if (old.getAttribute('TargetMode') === 'External' || !/^xl\/(?:[\w.-]+\/)*[\w.-]+\.xml$/.test(path)
      || path.split('/').includes('..')) throw new Error('模板中的样式路径不受支持。');
    const doc = await pkg.xml(path);
    if (doc.documentElement.localName !== 'styleSheet') throw new Error('模板中的样式表无效。');
    return { doc, path };
  }
  const path = 'xl/styles.xml';
  const ids = new Set(links.map(link => link.getAttribute('Id')));
  let id = 1;
  while (ids.has('rId' + id)) id++;
  const link = create(rels, 'Relationship');
  link.setAttribute('Id', 'rId' + id);
  link.setAttribute('Target', 'styles.xml');
  const ns = links.find(l => l.getAttribute('Type')?.endsWith('/worksheet'))?.getAttribute('Type')?.replace(/worksheet$/, '');
  link.setAttribute('Type', (ns || 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/') + 'styles');
  rels.appendChild(link);
  const types = pkg.types.documentElement;
  if (!Array.from(types.children).some(t => t.getAttribute('PartName') === '/' + path)) {
    const content = create(types, 'Override');
    content.setAttribute('PartName', '/' + path); content.setAttribute('ContentType', styleType);
    types.appendChild(content); changed.add('[Content_Types].xml');
  }
  const main = (await pkg.xml(pkg.primary)).documentElement.namespaceURI;
  const doc = document.implementation.createDocument(main, 'styleSheet', null);
  const root = doc.documentElement;
  for (const [name, entry] of [['fonts','font'],['fills','fill'],['borders','border'],['cellStyleXfs','xf'],['cellXfs','xf']]) {
    const group = create(root, name);
    group.setAttribute('count', entry === 'fill' ? '2' : '1');
    if (entry === 'fill') {
      for (const kind of ['none', 'gray125']) {
        const fill = create(root, 'fill'), pattern = create(root, 'patternFill');
        pattern.setAttribute('patternType', kind); fill.appendChild(pattern); group.appendChild(fill);
      }
    } else group.appendChild(create(root, entry));
    root.appendChild(group);
  }
  pkg.cache.set(path, doc);
  changed.add(relationship); changed.add(path);
  return { doc, path };
}

export async function dateStyleWriter(pkg: WorkbookPackage, changed: Set<string>) {
  const { doc, path } = await stylesheet(pkg, changed);
  const root = doc.documentElement, xfs = child(root, 'cellXfs');
  if (!xfs || !xfs.childElementCount) throw new Error('Excel 模板缺少基础单元格样式，请用表格软件另存后重试。');
  const styles = Array.from(xfs.children), display = readDisplayFormats(doc);
  const custom = new Map<string, string>(), clones = new Map<string, number>();
  const ids = new Set(Array.from(doc.getElementsByTagNameNS('*', 'numFmt'), fmt => {
    const id = fmt.getAttribute('numFmtId') ?? '';
    custom.set(fmt.getAttribute('formatCode') ?? '', id);
    return id;
  }));
  function formatId(code: string) {
    if (custom.has(code)) return custom.get(code)!;
    let id = 164;
    while (ids.has(String(id))) id++;
    if (id > 65535) throw new Error('Excel 模板无法添加更多日期格式。');
    let group = child(root, 'numFmts');
    if (!group) { group = create(root, 'numFmts'); root.prepend(group); }
    const fmt = create(root, 'numFmt');
    fmt.setAttribute('numFmtId', String(id)); fmt.setAttribute('formatCode', code);
    group.appendChild(fmt); group.setAttribute('count', String(group.childElementCount));
    ids.add(String(id)); custom.set(code, String(id));
    return String(id);
  }
  return (cell: Element, timed: boolean) => {
    const original = Number(cell.getAttribute('s') ?? 0);
    if (!styles[original]) throw new Error('Excel 日期占位符的原始样式无效。');
    if (display[original] === 'datetime' || !timed && display[original] === 'date') return;
    const key = original + (timed ? '-time' : '-date');
    if (!clones.has(key)) {
      if (xfs.childElementCount >= 64000) throw new Error('Excel 模板样式过多，请精简后重试。');
      const xf = styles[original].cloneNode(true) as Element;
      xf.setAttribute('numFmtId', formatId(timed ? 'yyyy-mm-dd hh:mm:ss' : 'yyyy-mm-dd'));
      xf.setAttribute('applyNumberFormat', '1');
      clones.set(key, xfs.childElementCount);
      xfs.appendChild(xf); xfs.setAttribute('count', String(xfs.childElementCount));
      changed.add(path);
    }
    cell.setAttribute('s', String(clones.get(key)));
  };
}
