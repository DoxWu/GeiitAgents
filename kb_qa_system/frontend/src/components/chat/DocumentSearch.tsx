import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { HttpClientError } from '@/api/client';
import { findDocumentText } from '@/api/documentChat';
import { Modal } from '@/components/common';
import { useToastStore } from '@/store/toastStore';
import type { DocumentChatUploadResponse, DocumentMatches, DocumentMatch, ReadingChoice } from '@/types/documentChat';

const action = 'rounded-md border border-line px-2.5 py-1.5 text-xs text-brand hover:bg-muted disabled:opacity-40';

function MatchText({ item }: { item: DocumentMatch }) {
  // Source offsets are Unicode code points. JS slice on a string uses UTF-16.
  const chars = Array.from(item.text);
  const start = item.match_start - item.start, end = item.match_end - item.start + 1;
  return <p className="whitespace-pre-wrap break-all text-sm leading-relaxed text-ink">
    {start > 100 && '…'}{chars.slice(Math.max(start - 100, 0), start).join('')}
    <mark className="rounded bg-brand/15 text-brand">{chars.slice(start, end).join('')}</mark>
    {chars.slice(end, end + 160).join('')}{chars.length > end + 160 && '…'}
  </p>;
}

export function DocumentSearch({ file, close, choose, onUnavailable }: {
  file: DocumentChatUploadResponse;
  close: () => void;
  choose: (choice: ReadingChoice) => void;
  onUnavailable?: () => void;
}) {
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState<DocumentMatches>();
  const [anchors, setAnchors] = useState<number[]>([0]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController>();
  const results = useRef<HTMLDivElement>(null);
  const { apiError } = useToastStore();
  useEffect(() => () => request.current?.abort(), []);
  const term = keyword.trim();
  const overLimit = term.length > 300 || Array.from(term).length > 150;

  async function search(cursors: number[]) {
    if (!term || overLimit || loading) return;
    const controller = new AbortController();
    request.current?.abort();
    request.current = controller;
    setLoading(true);
    setError('');
    try {
      const after = cursors.at(-1) ?? 0;
      const data = await findDocumentText(file.session_id, term, after, controller.signal);
      if (controller.signal.aborted) return;
      if (!Array.isArray(data?.items) || data.items.length > 8 ||
          data.items.some((item, i) => !validMatch(item, file.char_count, i ? data.items[i - 1].match_end : after)) ||
          (data.next_cursor != null && data.next_cursor !== data.items.at(-1)?.match_end)) {
        throw new Error('无法核对匹配位置，请重新查找。');
      }
      setAnchors(cursors);
      setPage(data);
      if (results.current) results.current.scrollTop = 0;
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof HttpClientError && [403, 404, 409].includes(err.status)) {
        close();
        onUnavailable?.();
        apiError('文档不可用', err);
      } else setError(err instanceof Error ? err.message : '暂时无法查找，请重试。');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  const next = page?.next_cursor;
  return createPortal(<Modal open onClose={close} title="查找原文" bodyClassName="max-h-[70dvh] space-y-3 overflow-y-auto">
    <p className="truncate text-xs text-ink-secondary" title={file.file_name}>{file.file_name} · 查找不调用模型</p>
    <form className="flex gap-2" onSubmit={e => { e.preventDefault(); void search([0]); }}>
      <input type="search" className="min-w-0 flex-1 rounded-md border border-line bg-canvas px-3 py-2 text-sm text-ink"
        placeholder="输入关键词或编号" aria-label="原文关键词" autoFocus value={keyword}
        onChange={e => {
          request.current?.abort();
          setLoading(false); setError(''); setPage(undefined); setKeyword(e.target.value);
        }} />
      <button className="flex shrink-0 items-center gap-1 rounded-md bg-brand px-4 text-sm text-white disabled:opacity-50"
        disabled={loading || !term || overLimit}>{loading && <Loader2 className="h-4 w-4 animate-spin" />}查找</button>
    </form>
    {overLimit && <p role="alert" className="text-xs text-danger">关键词最多 150 个字符，请缩短后查找。</p>}
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {page && <>
      <div className="flex items-center justify-between gap-1 text-xs text-ink-secondary">
        <span role="status">{page.items.length ? '第 ' + anchors.length + ' 页 · ' + page.items.length + ' 处' : '未找到匹配的原文'}</span>
        <div className="flex gap-1">
          <button type="button" className={action} aria-label="上一页匹配" disabled={loading || anchors.length < 2}
            onClick={() => search(anchors.slice(0, -1))}><ChevronLeft className="h-4 w-4"/></button>
          <button type="button" className={action} aria-label="下一页匹配" disabled={loading || !next}
            onClick={() => next && search([...anchors, next])}><ChevronRight className="h-4 w-4"/></button>
        </div>
      </div>
      <div ref={results} className="max-h-[43dvh] space-y-2 overflow-y-auto">
        {page.items.map(item => <article key={item.match_start} className="space-y-2 rounded-lg border border-line p-3">
          <MatchText item={item} />
          <details className="text-xs text-ink-secondary">
            <summary className="cursor-pointer">核对选段 · 字符 {item.start}–{item.end}</summary>
            <p className="mt-2 whitespace-pre-wrap break-all leading-relaxed">{item.text}</p>
          </details>
          <button type="button" className={action} disabled={loading} onClick={() => {
            choose({ mode: 'range', start: String(item.start), end: String(item.end) });
            close();
          }}>用这段提问</button>
        </article>)}
      </div>
    </>}
  </Modal>, document.body);
}

function validMatch(item: DocumentMatch, total: number, after: number) {
  return item && typeof item.text === 'string' && item.text.length <= 2300 &&
    [item.start, item.end, item.match_start, item.match_end].every(Number.isSafeInteger) &&
    item.start > 0 && item.end <= total && item.start <= item.match_start && item.match_start > after &&
    item.match_start <= item.match_end && item.match_end <= item.end &&
    Array.from(item.text).length === item.end - item.start + 1;
}
