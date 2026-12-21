import { useEffect, useRef, useState } from "react";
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

export function LocalMarkdown({ document, onChange }: { document: LocalDocument | null; onChange: (document: LocalDocument | null) => void }) {
  const unlocked = useWorkbenchStore(state => state.unlocked);
  const input = useRef<HTMLInputElement>(null);
  const readVersion = useRef(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [part, setPart] = useState(0);
  const [source, setSource] = useState(false);
  useEffect(() => () => { readVersion.current++; }, []);
  async function open(file?: File) {
    if (!file) return;
    const version = ++readVersion.current;
    setError("");
    setLoading(true);
    try {
      const { readLocalDocument } = await import('@/localKnowledge/documentImport');
      const doc = await readLocalDocument(file);
      if (version !== readVersion.current) return;
      onChange({ name: doc.name, content: doc.text }); setSource(false); setPart(0);
    } catch (reason) { if (version === readVersion.current) setError(reason instanceof Error ? reason.message : '本机解析失败。'); }
    finally { if (version === readVersion.current) setLoading(false); }
  }
  return <section className="flex min-h-0 flex-1 flex-col" aria-label="本地 Markdown 预览"
    onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void open(event.dataTransfer.files[0]); }}>
    <div className="flex min-h-12 items-center gap-2 border-b border-line px-4">
      <FileText size={16} className="shrink-0 text-ink-secondary" />
      <span className="min-w-0 flex-1 truncate text-sm" title={document?.name}>{document?.name || "本地文档"}</span>
      <span className="text-xs text-ink-tertiary">只读 · 不上传</span>
      <button className="work-icon" title="打开 Markdown、TXT、PDF、DOCX 或 PPTX" aria-label="打开 Markdown" onClick={() => input.current?.click()}><FileUp size={17} /></button>
      {document && <><button className="work-icon" title={source ? "预览" : "源文件"} aria-label={source ? "预览" : "源文件"} onClick={() => setSource(!source)}>{source ? <Eye size={17} /> : <Code2 size={17} />}</button>
        <button className="work-icon" title="关闭文件" aria-label="关闭文件" onClick={() => { readVersion.current++; onChange(null); setLoading(false); }}><X size={17} /></button></>}
      <input ref={input} type="file" accept=".md,.markdown,.txt,.pdf,.docx,.pptx" className="hidden" aria-label="选择 Markdown 文件" onChange={(event) => { void open(event.target.files?.[0]); event.target.value = ""; }} />
    </div>
    {unlocked && <div className="border-b border-line px-4 py-3"><ReferenceLibrary valueName={document?.name || '粘贴材料.txt'} valueContent={document?.content.slice(part * 100000, (part + 1) * 100000) || ''} maxCharacters={100000} disabled={loading} onLoad={(name, content) => { onChange({ name, content }); setPart(0); setSource(false); setError(''); }} /></div>}
    {unlocked && document && document.content.length > 100000 && <label className="px-4 py-2 text-xs text-ink-secondary">保存为本机文本快照的范围 <select className="work-input" value={part} onChange={e => setPart(Number(e.target.value))}>{Array.from({length: Math.ceil(document.content.length / 100000)}, (_, i) => <option key={i} value={i}>字符 {i * 100000 + 1}–{Math.min((i + 1) * 100000, document.content.length)}</option>)}</select></label>}
    {error && <p role="alert" className="px-4 py-2 text-sm text-danger">{error}</p>}
    <div className="min-h-0 flex-1 overflow-auto p-5">
      {loading ? <p role="status">读取中...</p> : document ? (source ? <pre className="whitespace-pre-wrap break-words font-mono text-sm">{document.content}</pre> : <PrivateMarkdown content={document.content} />) :
        <div className="flex h-full min-h-48 flex-col items-center justify-center gap-4 text-ink-tertiary">
          <FileText size={40} strokeWidth={1} />
          <button className="work-command" onClick={() => input.current?.click()}><FileUp size={16} />打开本机文件 · Markdown / TXT / PDF / DOCX / PPTX</button>
        </div>}
    </div>
  </section>;
}
