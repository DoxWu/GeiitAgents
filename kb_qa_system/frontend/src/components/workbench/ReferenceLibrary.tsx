import { Hint } from './Hint';
import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Save, Trash2 } from 'lucide-react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import type { LocalDocument, ReferenceLocation, StoredReferenceDocument } from '@/types/workbench';
import {
  MAX_REFERENCES, describeRange, downloadOriginal, saveOriginal, matchRange, type ReferenceRange,
} from '@/services/references';

type Segment = ReferenceRange & { id: string; revision: string };
const emptyReferences: StoredReferenceDocument[] = [];
type Props = {
  valueName: string;
  valueContent: string;
  location?: ReferenceLocation;
  file?: File;
  current?: LocalDocument['snapshot'];
  onBrowse?: (item: StoredReferenceDocument) => void;
  maxCharacters?: number;
  disabled?: boolean;
  onLoad: (name: string, content: string, item?: StoredReferenceDocument) => void;
};

// One visible result per file, with lookup in both directions. Do not copy
// entire documents or enumerate every matching offset for a common character.
function Match({ item, term, add, disabled }: {
  item: StoredReferenceDocument; term: string; disabled: boolean; add: (part: Segment) => void;
}) {
  const [pos, setPos] = useState(() => term ? item.content.indexOf(term) : -1);
  const whole = pos < 0;
  const range = whole ? { start: 0, end: item.content.length } : matchRange(item, pos, term.length);
  const next = whole ? -1 : item.content.indexOf(term, pos + term.length);
  const previous = pos > 0 ? item.content.lastIndexOf(term, pos - 1) : -1;
  const label = useMemo(() => pos < 0 ? item.content.length + ' 字符' :
    describeRange(item, matchRange(item, pos, term.length)), [item, pos, term.length]);
  const part = (r: ReferenceRange) => add({ id: item.id, revision: item.updatedAt, ...r });
  const page = item.location?.starts;
  const unit = page && page.findIndex(start => start > Math.max(pos, 0));
  const fullPage = page && unit !== undefined && !whole ? {
    start: page[unit < 0 ? page.length - 1 : unit - 1], end: unit < 0 ? item.content.length : page[unit],
  } : undefined;
  return <div className="grid min-w-0 gap-1 rounded border border-line p-2">
    <strong className="break-all">{item.name}</strong><span>{label}</span>
    <p className="line-clamp-3 break-words text-ink-secondary">{whole ? item.content.slice(0, 110) :
      <>{item.content.slice(Math.max(0, pos - 30), pos)}<mark>{term}</mark>{item.content.slice(pos + term.length, pos + term.length + 75)}</>}</p>
    <div className="flex flex-wrap gap-1">
      {!whole && <>
        <button type="button" className="work-command" disabled={previous < 0} onClick={() => setPos(previous)}>上一处</button>
        <button type="button" className="work-command" disabled={next < 0} onClick={() => setPos(next)}>下一处</button>
      </>}
      <button type="button" className="work-command" disabled={disabled} onClick={() => part(range)}>加入{whole ? '全文' : '片段'}</button>
      {fullPage && <button type="button" className="work-command" disabled={disabled} onClick={() => part(fullPage)}>加入整页</button>}
    </div>
  </div>;
}

export function ReferenceLibrary({ valueName, valueContent, location, file, current, maxCharacters = 100000, disabled, onLoad, onBrowse }: Props) {
  const store = useWorkbenchStore();
  const capture = useWorkbenchFence();
  const [choice, setChoice] = useState(current);
  const [search, setSearch] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [keepFile, setKeepFile] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const options = store.referenceDocuments ?? emptyReferences;
  const selected = options.find(item => item.id === choice?.id && item.updatedAt === choice.updatedAt);
  const alreadySaved = current && options.some(item => current.id === item.id && current.updatedAt === item.updatedAt);
  const inactive = Boolean(disabled || busy);
  const term = search.trim();
  const matches = useMemo(() => showSearch ? options.filter(item =>
    !term || item.name.includes(term) || item.content.includes(term)) : [], [showSearch, options, term]);
  useEffect(() => { setKeepFile(false); setNotice(''); setError(''); }, [file, valueName]);
  useEffect(() => { if (current) setChoice(current); }, [current]);
  function choose(item?: StoredReferenceDocument) {
    setChoice(item ? { id: item.id, updatedAt: item.updatedAt } : undefined);
    setNotice(''); setError('');
  }
  const entries = useMemo(() => segments.map(range => {
    const doc = options.find(item => item.id === range.id && item.updatedAt === range.revision);
    if (!doc) return null;
    const title = doc.name + ' · ' + describeRange(doc, range);
    const header = '【' + title + '】\n';
    return { doc, range, title, header, size: header.length + range.end - range.start };
  }), [segments, options]);
  const valid = entries.filter((item): item is NonNullable<typeof item> => !!item);
  const length = valid.reduce((n, item) => n + item.size, 0) + Math.max(0, valid.length - 1) * 2;
  function add(part: Segment) {
    if (segments.some(x => x.id === part.id && x.start === part.start && x.end === part.end && x.revision === part.revision)) return;
    setSegments([...segments, part]);
  }
  function loadParts() {
    if (inactive || valid.length !== segments.length || length > maxCharacters) return;
    const combined = valid.map(({ header, doc, range }) => header + doc.content.slice(range.start, range.end)).join('\n\n');
    onLoad('组合材料.txt', combined); setSegments([]); setNotice('已载入所选引用。');
  }
  async function save(target?: StoredReferenceDocument) {
    if (inactive) return;
    if (target && !window.confirm('用当前材料更新“' + target.name + '”？旧快照将被替换。'
      + (target.original && !(keepFile && file) ? '此次只存文字，已保存的旧原件也将删除。' : '')
      + '已生成的任务不变，待处理的旧引用需重新选择。')) return;
    const active = capture();
    setBusy(true); setError(''); setNotice('');
    try {
      const original = file && keepFile ? await saveOriginal(file) : undefined;
      if (!active()) return;
      const id = await store.saveReferenceDocument(valueName || '粘贴材料.txt', valueContent, {
        location, original, replace: target && { id: target.id, updatedAt: target.updatedAt },
      });
      if (active()) {
        choose(useWorkbenchStore.getState().referenceDocuments.find(item => item.id === id));
        setNotice(target ? '已更新本机快照。' : original ? '文本与原件已加密保存到本机。' : '材料已加密保存到本机资料库。');
      }
    } catch (reason) { if (active()) setError(reason instanceof Error ? reason.message : '保存材料失败。'); }
    finally { if (active()) setBusy(false); }
  }
  async function remove() {
    if (inactive || !selected || !window.confirm('从本机资料库删除“' + selected.name + '”及其已保存的原件？已创建的任务不受影响。')) return;
    const active = capture();
    setBusy(true); setError(''); setNotice('');
    try {
      await store.removeReferenceDocument(selected.id, selected.updatedAt);
      if (active()) { choose(); setNotice('材料已从本机资料库删除。'); }
    } catch (reason) { if (active()) setError(reason instanceof Error ? reason.message : '删除材料失败。'); }
    finally { if (active()) setBusy(false); }
  }
  return <section className="grid min-w-0 gap-2 border-t border-line pt-3" aria-label="本机加密参考资料库">
    <div className="flex flex-wrap items-center gap-2">
      <BookOpen size={16} aria-hidden="true" />
      <label className="work-label min-w-0 flex-1 basis-48">本机资料库
        <select aria-label="本机资料库" className="work-input min-w-0" value={selected?.id ?? ''} disabled={inactive || !options.length}
          onChange={e => choose(options.find(item => item.id === e.target.value))}>
          <option value="">选择已保存的材料 · {options.length}/{MAX_REFERENCES}</option>
          {options.map(item => <option key={item.id} value={item.id}>{item.name} · {item.original ? '含原件' : '文本'} · {new Date(item.updatedAt).toLocaleString()}</option>)}
        </select>
      </label>
      <button type="button" className="work-command" disabled={inactive || alreadySaved || !valueContent.trim()} onClick={() => void save()}>
        <Save size={15} />保存当前材料
      </button>
      <button type="button" className="work-icon" title="载入所选材料" aria-label="载入所选材料"
        disabled={inactive || !selected || selected.content.length > maxCharacters}
        onClick={() => selected && onLoad(selected.name, selected.content, selected)}><BookOpen size={16} /></button>
      <button type="button" className="work-icon" title="删除所选材料" aria-label="删除所选材料"
        disabled={inactive || !selected} onClick={() => void remove()}><Trash2 size={16} /></button>
      <Hint label="参考资料保存">快照只保存在本机加密库，默认只存文字。原件仅供本机下载，不随引用发送。云端任务仍须单独授权。</Hint>
    </div>
    {choice && !selected && !busy && <p role="status" className="text-xs text-ink-secondary">所选快照已更新或删除，请重新选择。</p>}
    {(file || selected) && <div className="flex flex-wrap items-center gap-2 text-xs">
      {file && <label className="flex items-center gap-1"><input type="checkbox" checked={keepFile} disabled={inactive}
        onChange={e => setKeepFile(e.target.checked)} />同时加密保存原件 · {Math.ceil(file.size / 1024)} KiB</label>}
      {selected && <>
        <span>{selected.content.length} 字符 · {selected.original ? '文本和原件' : '文本快照'}</span>
        {onBrowse && <button type="button" className="work-command" disabled={inactive} onClick={() => onBrowse(selected)}>浏览并选段</button>}
        {!current && !!valueContent.trim() && <button type="button" className="work-command" disabled={inactive}
          onClick={() => void save(selected)}>更新所选快照</button>}
        {selected.original && <button type="button" className="work-command" disabled={inactive} onClick={() => {
          try { downloadOriginal(selected); } catch { setError('无法下载原件，请重新选择原文件。'); }
        }}>下载原件</button>}
      </>}
    </div>}
    {selected && selected.content.length > maxCharacters &&
      <p className="text-xs text-ink-secondary">全文超过本次 {maxCharacters} 字符上限，可{onBrowse ? '浏览选段或' : ''}从下方搜索并选取片段。</p>}
    {!!options.length && <details className="min-w-0 text-xs" onToggle={e => setShowSearch(e.currentTarget.open)}>
      <summary className="cursor-pointer text-ink-secondary">搜索本机文本快照 · 多选引用</summary>
      <div className="mt-2 grid min-w-0 gap-2">
        <input className="work-input" aria-label="搜索资料库正文" placeholder="输入关键词定位原文片段"
          maxLength={150} value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
        <div className="grid max-h-52 min-w-0 gap-2 overflow-y-auto">
          {matches.map(item => <Match key={item.id + ':' + item.updatedAt + ':' + term} item={item} term={term} add={add} disabled={inactive} />)}
          {!matches.length && term && <p>没有找到匹配的快照。</p>}
        </div>
        {!!entries.length && <div className="grid max-h-44 min-w-0 gap-1 overflow-auto">
          {entries.map((part, i) => <button key={i} className="work-command justify-start" type="button"
            onClick={() => setSegments(segments.filter((_, n) => n !== i))}>移除 · {part?.title ?? '快照失效，请重选'}</button>)}
          <button className="work-command" disabled={inactive || valid.length !== segments.length || length > maxCharacters}
            type="button" onClick={loadParts}>载入 {valid.length} 份引用 · {length} / {maxCharacters} 字符</button>
        </div>}
      </div>
    </details>}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {notice && <p role="status" className="text-xs text-ink-secondary">{notice}</p>}
  </section>;
}
