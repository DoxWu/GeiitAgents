import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { describeRange, matchRange, readingRanges, safeBreak, type ReferenceRange } from '@/services/references';
import type { LocalDocument } from '@/types/workbench';
import { Hint } from './Hint';

type Props = {
  doc: LocalDocument;
  preview?: (text: string) => ReactNode;
  onQuote?: (selection: ReferenceRange) => void;
  target?: '对话' | '任务' | '工作流';
  cancel?: () => void;
  disabled?: boolean;
};

// Read one bounded block at a time, keeping absolute offsets into the extracted
// source. A rendered Markdown selection cannot safely be mapped back to source.
export function ReferenceReader({ doc, preview, onQuote, target = '对话', cancel, disabled }: Props) {
  const area = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [match, setMatch] = useState(-1);
  const [selected, setSelected] = useState<ReferenceRange>();
  const ranges = useMemo(() => readingRanges(doc), [doc]);
  const [page, setPage] = useState(0);
  const active = ranges[page] ?? ranges[0];
  const term = search.trim();
  const matched = !!(active && term && match >= active.start && match < active.end);
  const raw = matched || !preview;
  const range = useMemo(() => selected ?? (matched ? matchRange(doc, match, term.length) : active),
    [selected, matched, doc, match, term.length, active]);
  const label = useMemo(() => range ? describeRange(doc, range) : '', [doc, range]);
  const pages = useMemo(() => ranges.map(r => doc.location ? describeRange(doc, r) : '字符 ' + (r.start + 1) + '–' + r.end), [doc, ranges]);
  useEffect(() => {
    const current = doc.selection?.start ?? 0;
    setPage(Math.max(0, ranges.findIndex(r => current >= r.start && current < r.end)));
    setSearch(''); setMatch(-1); setSelected(undefined);
  }, [doc, ranges]);
  useEffect(() => { setSelected(undefined); }, [raw]);
  useEffect(() => {
    const mark = area.current?.querySelector('mark');
    if (mark) mark.scrollIntoView?.({ block: 'nearest' });
    else if (area.current) area.current.scrollTop = 0;
  }, [match, active, raw]);

  function find(value: string, direction: -1 | 0 | 1 = 0) {
    setSearch(value); setSelected(undefined);
    const needle = value.trim();
    if (!needle) { setMatch(-1); return; }
    const { content } = doc;
    let at = direction < 0 ? (match <= 0 ? -1 : content.lastIndexOf(needle, match - 1))
      : content.indexOf(needle, direction && match >= 0 ? match + needle.length : 0);
    if (direction && at < 0) at = direction < 0 ? content.lastIndexOf(needle) : content.indexOf(needle);
    setMatch(at);
    if (at >= 0) setPage(ranges.findIndex(r => r.start <= at && r.end > at));
  }
  function turn(index: number) {
    setPage(index); setMatch(-1); setSearch(''); setSelected(undefined);
  }
  function selectText() {
    const selection = window.getSelection(), block = area.current?.querySelector('pre');
    if (!selection || !block || !selection.rangeCount || selection.isCollapsed) { setSelected(undefined); return; }
    const span = selection.getRangeAt(0);
    if (!block.contains(span.commonAncestorContainer)) { setSelected(undefined); return; }
    const prefix = span.cloneRange();
    prefix.selectNodeContents(block);
    prefix.setEnd(span.startContainer, span.startOffset);
    const from = active.start + prefix.toString().length;
    const start = safeBreak(doc.content, from), end = safeBreak(doc.content, from + span.toString().length);
    setSelected(end > start && doc.content.slice(start, end).trim() ? { start, end } : undefined);
  }
  if (!active) return null;
  const compact = target !== '对话';
  const action = selected ? '选中文字' : matched ? '片段' : '本段';
  const text = doc.content.slice(active.start, active.end);
  return <div className={compact ? 'grid min-w-0 gap-2 rounded border border-line p-3' : 'flex min-h-0 min-w-0 flex-1 flex-col'}>
    <div className={'grid min-w-0 shrink-0 gap-2 text-xs ' + (compact ? '' : 'border-b border-line px-4 py-2')}>
      {compact && <div className="flex flex-wrap items-center gap-2">
        <strong className="min-w-0 flex-1 break-all">{doc.name} · {doc.content.length} 字符</strong>
        {cancel && <button type="button" className="work-command" onClick={cancel} disabled={disabled}>取消选材</button>}
      </div>}
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        <input className="work-input min-w-0 flex-1 basis-32" aria-label="在当前材料中查找" placeholder="在全文中查找" value={search}
          maxLength={150} onChange={e => find(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); if (!e.nativeEvent.isComposing) find(search, e.shiftKey ? -1 : 1); }
          }} />
        <button type="button" className="work-command" disabled={!matched} onClick={() => find(search, -1)}>上一个匹配</button>
        <button type="button" className="work-command" disabled={!matched} onClick={() => find(search, 1)}>下一个匹配</button>
        {term && !matched && <span role="status">未匹配</span>}
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {ranges.length > 1 && <>
          <button type="button" className="work-command" disabled={page <= 0} onClick={() => turn(page - 1)}>上一页</button>
          <select aria-label="阅读位置" className="work-input min-w-0 flex-1 basis-32" value={page} onChange={e => turn(Number(e.target.value))}>
            {pages.map((name, i) => <option key={i} value={i}>{name}</option>)}
          </select>
          <button type="button" className="work-command" disabled={page + 1 >= ranges.length} onClick={() => turn(page + 1)}>下一页</button>
        </>}
        {onQuote && <button type="button" className="work-command" title={label}
          disabled={disabled || (!selected && !!term && !matched) || !doc.content.slice(range.start, range.end).trim()}
          onClick={() => onQuote(range)}>{target === '对话' ? '在对话中引用' + action : '将' + action + '用于' + target}</button>}
        {selected && <button type="button" className="work-command" onClick={() => setSelected(undefined)}>取消文字选择</button>}
        {onQuote && <Hint label="选段引用">搜索后引用命中位置附近的文字。{raw ? '在下方选中文字可精确指定范围。' : '切换到提取文本后，还能用鼠标选取原文。'}请在发送前核对。</Hint>}
      </div>
      {(compact || selected || matched) && <span className="text-ink-secondary">{label}</span>}
      {!!doc.warnings?.length && <details><summary className="cursor-pointer text-ink-secondary">提取说明</summary>{doc.warnings.map(note => <p key={note}>{note}</p>)}</details>}
    </div>
    <div ref={area} className={compact ? 'max-h-60 min-w-0 overflow-auto rounded bg-muted p-3' : 'min-h-0 min-w-0 flex-1 overflow-auto p-5'}>
      {raw ? <pre tabIndex={0} className="whitespace-pre-wrap break-words font-mono text-sm" onMouseUp={selectText} onTouchEnd={selectText} onKeyUp={selectText}>
        {matched ? <>{doc.content.slice(active.start, match)}<mark>{term}</mark>{doc.content.slice(match + term.length, active.end)}</> : text}
      </pre> : preview(text)}
    </div>
  </div>;
}
