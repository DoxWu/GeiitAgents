import { useState } from 'react';
import { Search } from 'lucide-react';
import { DocumentSearch } from './DocumentSearch';
import type { DocumentChatUploadResponse, DocumentExcerpt, ReadingChoice } from '@/types/documentChat';
import { readingRequest } from '@/services/documentReading';

const inputStyle = 'min-w-0 rounded-md border border-line bg-surface px-2 py-1.5 text-ink';
const actionStyle = 'rounded-md px-2 py-1.5 text-brand hover:bg-muted disabled:opacity-50';

export function DocumentReading({ file, choice, change, disabled, onUnavailable }: {
  file: DocumentChatUploadResponse;
  choice: ReadingChoice;
  change: (next: ReadingChoice) => void;
  disabled: boolean;
  onUnavailable?: () => void;
}) {
  const [searching, setSearching] = useState(false);
  if (!file.context_mode || !file.context_limit) return null;
  const limit = file.context_limit, total = file.char_count;
  const long = file.context_mode === 'excerpts';
  const range = choice.mode === 'range';
  const valid = !!readingRequest(file, choice);
  function target(end: number) {
    change({ mode: 'range', start: String(Math.max(1, end - limit + 1)), end: String(end) });
  }
  return <fieldset className="mx-auto mb-2 flex min-w-0 max-w-3xl flex-wrap items-center gap-2 text-xs text-ink-secondary" disabled={disabled} aria-label="文档阅读范围">
    <label className="flex items-center gap-2">本轮阅读
      <select className={inputStyle} value={choice.mode} aria-label="本轮阅读" onChange={e => {
        const mode = e.target.value as ReadingChoice['mode'];
        change({ ...choice, mode });
      }}>
        <option value="auto">{long ? '按问题匹配' : '全文'}</option>
        {long && <option value="overview">通篇摘读</option>}
        <option value="range">指定字符范围</option>
      </select>
    </label>
    {file.can_search && <>
      <button type="button" className={actionStyle + ' inline-flex items-center gap-1'} onClick={() => setSearching(true)}>
        <Search className="h-3.5 w-3.5" />查找原文
      </button>
      {searching && !disabled && <DocumentSearch file={file} close={() => setSearching(false)}
        choose={change} onUnavailable={onUnavailable} />}
    </>}
    {long && <>
      <button className={actionStyle} type="button" onClick={() => target(Math.min(limit, total))}>文首</button>
      <button className={actionStyle} type="button" onClick={() => target(total)}>文末</button>
    </>}
    {range ? <>
      <div className="flex items-center gap-2">
        <input className={inputStyle + ' w-24'} inputMode="numeric" aria-label="起始字符" maxLength={12}
          value={choice.start} onChange={e => change({ ...choice, start: e.target.value })} />
        <span>至</span>
        <input className={inputStyle + ' w-24'} inputMode="numeric" aria-label="结束字符" maxLength={12}
          value={choice.end} onChange={e => change({ ...choice, end: e.target.value })} />
      </div>
      {valid ? <span>共 {(Number(choice.end) - Number(choice.start) + 1).toLocaleString()} 字符 · 含首尾</span> :
        <span role="alert" className="text-danger">请在 1–{total.toLocaleString()} 内选择连续范围，最多 {limit.toLocaleString()} 字符</span>}
    </> : long && <span>{choice.mode === 'overview' ? '从头到尾均匀选段' : '全文检索相关片段'} · 每轮至多 {limit.toLocaleString()} 字符</span>}
  </fieldset>;
}

export function DocumentEvidence({ parts, change, disabled }: {
  parts: DocumentExcerpt[]; change: (choice: ReadingChoice) => void; disabled: boolean;
}) {
  if (!parts.length) return null;
  return <details className="mt-2 min-w-0 rounded-lg border border-line p-3 text-xs text-ink-secondary">
    <summary className="cursor-pointer font-medium">本轮提供给模型的原文 · {parts.length} 段</summary>
    <div className="mt-2 grid min-w-0 gap-1">
      <p>位置按解析后的正文计算。可展开核对，或指定其中一段继续提问。</p>
      {parts.map(({ start, end, text }, i) => <details key={start} className="min-w-0 rounded bg-muted/40 p-2">
        <summary className="cursor-pointer">片段{i + 1} · 字符 {start}–{end}</summary>
        <pre className="my-2 max-h-60 overflow-auto whitespace-pre-wrap break-all font-sans leading-relaxed text-ink">{text}</pre>
        <button type="button" className={actionStyle} disabled={disabled}
          onClick={() => change({ mode: 'range', start: String(start), end: String(end) })}>下轮只读这段</button>
      </details>)}
    </div>
  </details>;
}
