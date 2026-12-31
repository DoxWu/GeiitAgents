import { useEffect, useRef, useState } from "react";
import { MAX_REFERENCE_CHARS, openReference, referenceSnapshot } from '@/services/references';
import { ReferenceReader } from './ReferenceReader';
import { FileUp, X, FileText, Code2, Eye } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { LocalDocument } from "@/types/workbench";
import { useWorkbenchStore } from '@/store/workbenchStore';
import { ReferenceLibrary } from './ReferenceLibrary';

export const MAX_MARKDOWN_BYTES = 2 * 1024 * 1024;

export function PrivateMarkdown({ content }: { content: string }) {
  return <div className="private-markdown"><ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml
    components={{
      img: ({ alt }) => <span className="inline-flex items-center gap-1 text-ink-tertiary"><FileText size={14} />{alt || "图片"}</span>,
      a: ({ children }) => <span className="text-brand underline">{children}</span>,
    }}>{content}</ReactMarkdown></div>;
}

export function LocalMarkdown({ document, onChange, onQuote, onUnlock }: {
  document: LocalDocument | null;
  onChange: (document: LocalDocument | null) => void;
  onQuote?: (document: LocalDocument) => void;
  onUnlock?: () => void;
}) {
  const unlocked = useWorkbenchStore(state => state.unlocked);
  const input = useRef<HTMLInputElement>(null);
  const readVersion = useRef(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [source, setSource] = useState(false);
  useEffect(() => () => { readVersion.current++; }, []);
  useEffect(() => { setSource(false); }, [document]);
  async function open(file?: File) {
    if (!file) return;
    const version = ++readVersion.current;
    setError('');
    setLoading(true);
    try {
      const doc = await openReference(file);
      if (version !== readVersion.current) return;
      onChange(doc);
    } catch (reason) {
      if (version === readVersion.current) setError(reason instanceof Error ? reason.message : '本机解析失败。');
    } finally { if (version === readVersion.current) setLoading(false); }
  }
  return <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label="本地 Markdown 预览"
    onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); void open(e.dataTransfer.files[0]); }}>
    <div className="flex min-h-12 shrink-0 items-center gap-2 border-b border-line px-4">
      <FileText size={16} className="shrink-0 text-ink-secondary" />
      <span className="min-w-0 flex-1 truncate text-sm" title={document?.name}>{document?.name || '本地文档'}</span>
      <span className="hidden text-xs text-ink-tertiary sm:inline">{document?.snapshot ? '快照' : '只读'} · 不上传</span>
      {!unlocked && onUnlock && <button type="button" className="work-command shrink-0" onClick={onUnlock}>解锁资料库</button>}
      <button className="work-icon" title="打开 Markdown、TXT、PDF、DOCX 或 PPTX" aria-label="打开 Markdown"
        onClick={() => input.current?.click()}><FileUp size={17} /></button>
      {document && <>
        <button className="work-icon" title={source ? '预览' : '提取文本'} aria-label={source ? '预览' : '源文件'}
          onClick={() => { setSource(!source); }}>{source ? <Eye size={17} /> : <Code2 size={17} />}</button>
        <button className="work-icon" title="关闭文件" aria-label="关闭文件"
          onClick={() => { readVersion.current++; onChange(null); setLoading(false); setError(''); }}><X size={17} /></button>
      </>}
      <input ref={input} type="file" accept=".md,.markdown,.txt,.pdf,.docx,.pptx" className="hidden" aria-label="选择 Markdown 文件"
        onChange={e => { void open(e.target.files?.[0]); e.target.value = ''; }} />
    </div>
    {unlocked && <div className="max-h-[38%] shrink-0 overflow-auto border-b border-line px-4 py-2">
      <ReferenceLibrary valueName={document?.name || '粘贴材料.txt'} valueContent={document?.content ?? ''}
        file={document?.file} location={document?.location} current={document?.snapshot} maxCharacters={MAX_REFERENCE_CHARS}
        disabled={loading} onLoad={(name, content, item) => {
          readVersion.current++;
          onChange(item ? referenceSnapshot(item) : { name, content });
          setLoading(false); setError('');
        }} />
    </div>}
    {error && <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p>}
    {loading ? <p role="status" className="p-5">读取中...</p> : document ?
      <ReferenceReader doc={document} preview={source ? undefined : content => <PrivateMarkdown content={content} />}
        onQuote={unlocked && onQuote ? selection => onQuote({ ...document, selection }) : undefined} /> :
        <div className="flex h-full min-h-48 flex-col items-center justify-center gap-4 text-ink-tertiary">
          <FileText size={40} strokeWidth={1} />
          <button className="work-command" onClick={() => input.current?.click()}><FileUp size={16} />打开本机文件 · Markdown / TXT / PDF / DOCX / PPTX</button>
        </div>}
  </section>;
}
