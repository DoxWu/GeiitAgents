import { useEffect, useRef, useState } from 'react';
import { Download, FileCode2, GitCompareArrows, Pencil, RotateCcw, Save } from 'lucide-react';
import { PrivateMarkdown } from './LocalMarkdown';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { WorkArtifact } from '@/types/workbench';
import { ArtifactComparison } from './ArtifactComparison';
import { WorkbookExport } from './WorkbookExport';
import type { WorkbookPlan } from '@/officeTasks/excelLayout';
import { documentExportContent } from '@/officeTasks/document';
import { finishLabel } from '@/services/modelStream';
import { DEFAULT_DOCX_FORMAT, type DocxFormatOptions, type DocxStyle } from '@/officeTasks/docxStyles';
import { DocxStyleSelect } from './DocxStyleSelect';
import type { DocumentOutputFormat } from '@/officeTasks/document';
import { generatedHtmlDocument } from '@/officeTasks/html';
import { webTaskAssets, type WebSource } from '@/officeTasks/webAssets';

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ImageAddresses({ task, insert }: { task: WebSource; insert: (url: string) => void }) {
  if (!task.referenceImages?.length) return null;
  try {
    const assets = webTaskAssets(task);
    return <details className="mt-2 text-xs">
      <summary className="cursor-pointer">插入素材地址 · {assets.length} 张</summary>
      <div className="grid max-h-52 gap-1 overflow-auto p-1">
        {assets.map(({ id, image }, i) => <button key={id} type="button" onClick={() => insert('asset://' + id)}
          className="flex min-w-0 items-center gap-2 rounded p-1 text-left hover:bg-muted">
          <img src={image.dataUrl} alt="" loading="lazy" className="h-10 w-14 shrink-0 object-contain" />
          <span className="min-w-0"><span className="block truncate">{i + 1}. {image.name}</span><code className="break-all">asset://{id}</code></span>
        </button>)}
      </div>
    </details>;
  } catch (e) { return <p role="alert">{e instanceof Error ? e.message : '无法读取素材清单。'}</p>; }
}

export function DocumentArtifact({ versions, preferredFormat }: { versions: WorkArtifact[]; preferredFormat?: DocumentOutputFormat }) {
  const store = useWorkbenchStore();
  const ordered = [...versions].sort((a, b) => b.version - a.version);
  const [selected, setSelected] = useState('');
  const artifact = ordered.find(item => item.id === selected) ?? ordered[0];
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [docxStyle, setDocxStyle] = useState<DocxStyle>('standard');
  const [docxFormat, setDocxFormat] = useState<DocxFormatOptions>(DEFAULT_DOCX_FORMAT);
  const [comparing, setComparing] = useState(false);
  const [restorePlan, setRestorePlan] = useState<{ sourceId: string; latestId: string; sourceVersion: number; nextVersion: number } | null>(null);
  const mounted = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const isWeb = preferredFormat === 'html';
  const editorLabel = isWeb ? '编辑 HTML' : '编辑 Markdown';
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => { if (editing && draft !== artifact?.content) event.preventDefault(); };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [editing, draft, artifact?.content]);
  if (!artifact) return null;
  const task = store.taskRuns.find(item => item.id === artifact.taskId);
  function insertAddress(url: string) {
    const area = editor.current;
    if (!area || busy) return;
    const { selectionStart: start, selectionEnd: end } = area;
    const next = draft.slice(0, start) + url + draft.slice(end);
    if (next.length > 1_000_000) { setError('超过编辑长度，请缩减内容后再插入。'); return; }
    setDraft(next);
    requestAnimationFrame(() => {
      if (editor.current !== area) return;
      area.focus();
      area.setSelectionRange(start + url.length, start + url.length);
    });
  }
  async function save() {
    setBusy(true); setError(''); setNotice('');
    try {
      const id = await store.saveArtifactVersion(artifact.id, draft);
      if (mounted.current) { setSelected(id); setEditing(false); setDraft(''); setNotice('版本已保存到本机加密库。'); }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '保存失败。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function exportWord() {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await store.exportArtifactDocx(artifact.id, docxStyle, docxFormat);
      if (mounted.current && useWorkbenchStore.getState().unlocked) {
        download(new Blob([result.bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), result.name);
        setNotice(['已生成所选版本的 DOCX。', ...result.warnings].join(' '));
      }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '导出失败。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function exportHtml() {
    setBusy(true); setError(''); setNotice('');
    try {
      const html = preferredFormat === 'html'
        ? generatedHtmlDocument(artifact.content, task)
        : (await import('@/officeTasks/html')).markdownToHtml(documentExportContent(artifact), artifact.name.replace(/\.md$/i, '')).html;
      if (mounted.current && useWorkbenchStore.getState().unlocked) {
        download(new Blob([html], { type: 'text/html;charset=utf-8' }), `${artifact.name.replace(/\.md$/i, '')}-v${artifact.version}.html`);
        setNotice('已生成所选版本的 HTML。下载后请在隔离环境检查脚本和页面内容。');
      }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '导出失败。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  async function exportOffice(format: 'pptx' | 'xlsx' | 'xls', plan?: WorkbookPlan) {
    setBusy(true); setError(''); setNotice('');
    try {
      const result = plan ? await store.exportArtifactOffice(artifact.id, format, plan) : await store.exportArtifactOffice(artifact.id, format);
      if (mounted.current && useWorkbenchStore.getState().unlocked) {
        download(new Blob([result.bytes], { type: result.mimeType }), result.name);
        const label = format === 'pptx' ? 'PPTX 演示文稿' : format === 'xls' ? 'XLS 工作簿' : 'XLSX 工作簿';
        setNotice([`已生成 ${label}。`, ...result.warnings].join(' '));
      }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '导出失败。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  function exportPreferred() {
    if (preferredFormat === 'markdown') {
      download(new Blob([documentExportContent(artifact)], { type: 'text/markdown;charset=utf-8' }), `${artifact.name.replace(/\.md$/i, '')}-v${artifact.version}.md`);
    } else if (preferredFormat === 'html') void exportHtml();
    else if (preferredFormat === 'docx') void exportWord();
    else if (preferredFormat === 'pptx' || preferredFormat === 'xlsx' || preferredFormat === 'xls') void exportOffice(preferredFormat);
  }
  async function restore() {
    if (!restorePlan) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const id = await store.restoreArtifactVersion(restorePlan.sourceId, restorePlan.latestId);
      if (mounted.current) { setSelected(id); setRestorePlan(null); setNotice(`已将版本 ${restorePlan.sourceVersion} 的内容保存为新版本，原有版本保留。`); }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '恢复失败。'); }
    finally { if (mounted.current) setBusy(false); }
  }
  return <article className="mt-6 border-t border-line pt-5" aria-label="文档成果">
    <div className="flex flex-wrap items-center gap-3"><div className="min-w-0 flex-1"><h3 className="truncate font-semibold">{artifact.name}</h3><p className="mt-1 text-xs text-ink-secondary">版本 {artifact.version} · SHA-256 {artifact.sha256.slice(0, 12)}…</p></div>
      <select aria-label="成果版本" className="work-input w-auto" value={artifact.id} disabled={busy || editing} onChange={e => { setSelected(e.target.value); setError(''); setNotice(''); setRestorePlan(null); }}>
        {ordered.map(item => <option key={item.id} value={item.id}>版本 {item.version}{item.restoredFromArtifactId ? ` · 恢复自版本 ${ordered.find(source => source.id === item.restoredFromArtifactId)?.version ?? '未知'}` : item.parentArtifactId ? ' · 手动编辑' : ' · 模型生成'}</option>)}
      </select>
    </div>
    <div className="mt-5 max-h-[50vh] overflow-auto rounded border border-line p-3" tabIndex={0} role="region" aria-label="文档内容预览">{isWeb ? <pre className="whitespace-pre-wrap break-words text-xs">{editing ? draft : artifact.content}</pre> : <PrivateMarkdown content={editing ? draft : artifact.content} />}</div>
    <div className="mt-3 flex flex-wrap gap-2">
      {!isWeb && preferredFormat && <button className="work-command bg-brand text-white" disabled={busy || editing} onClick={exportPreferred}><Download size={16} />导出所选格式</button>}
      <button className="work-command" disabled={busy || editing} onClick={() => download(new Blob([documentExportContent(artifact)], { type: 'text/markdown;charset=utf-8' }), `${artifact.name.replace(/\.md$/i, '')}-v${artifact.version}.md`)}><Download size={16} />下载 Markdown</button>
      {!isWeb && <>
        <DocxStyleSelect value={docxStyle} onChange={setDocxStyle} format={docxFormat} onFormatChange={setDocxFormat} disabled={busy || editing} />
      <button className="work-command" disabled={busy || editing} onClick={() => void exportWord()}><Download size={16} />{busy && !editing ? '正在导出…' : '导出 DOCX'}</button>
      <button className="work-command" disabled={busy || editing} onClick={() => void exportOffice('pptx')}><Download size={16} />导出 PPTX</button>
      <button className="work-command" disabled={busy || editing} onClick={() => void exportOffice('xlsx')}><Download size={16} />导出 XLSX</button>
      <button className="work-command" disabled={busy || editing} onClick={() => void exportOffice('xls')}><Download size={16} />导出 XLS</button>
      </>}
      <button className="work-command" disabled={busy || editing} onClick={() => void exportHtml()}><FileCode2 size={16} />导出 HTML</button>
      {!editing && <button className="work-command" disabled={busy || artifact.id !== ordered[0].id} onClick={() => { setDraft(artifact.content); setEditing(true); setSelected(artifact.id); setNotice(''); setError(''); setRestorePlan(null); setComparing(false); }}><Pencil size={16} />编辑新版本</button>}
      {ordered.length > 1 && <button className="work-command" disabled={busy || editing} aria-expanded={comparing} onClick={() => setComparing(value => !value)}><GitCompareArrows size={16} />{comparing ? '关闭版本对比' : '对比版本'}</button>}
      {artifact.id !== ordered[0].id && <button className="work-command" disabled={busy || editing || artifact.content === ordered[0].content} onClick={() => {
        setError(''); setNotice(''); setRestorePlan({ sourceId: artifact.id, latestId: ordered[0].id, sourceVersion: artifact.version, nextVersion: ordered[0].version + 1 });
      }}><RotateCcw size={16} />恢复为新版本</button>}
    </div>
    {!isWeb && (preferredFormat === 'xlsx' || /(?:^[ \t]*\|.*\|[ \t]*$|^[ \t]*:?-+:?[ \t]*\|[ \t]*:?-+)/m.test(artifact.content)) && <WorkbookExport
      key={artifact.id} title={task?.title || artifact.name} content={documentExportContent(artifact)} disabled={busy || editing}
      previous={[...(store.toolRuns || [])].reverse().find(t => t.sourceArtifactId === artifact.id &&
        t.tool === 'document.export-xlsx' && t.status === 'succeeded' && t.arguments?.includes('"workbook":'))?.arguments}
      exportWith={plan => exportOffice('xlsx', plan)} />}
    {isWeb ? <p className="mt-3 text-xs text-ink-secondary">HTML 按当前版本嵌入任务原图。编辑时可选中需要替换的地址，再从下方插入本任务的素材。</p> :
      <p className="mt-3 text-xs leading-5 text-ink-secondary">DOCX、PPTX、XLS、XLSX 和 HTML 均在本机转换并记录校验值；直接导出 XLSX 使用默认格式，列设置需点“按设置导出 XLSX”。XLS 仅导出首表，不含公式。DOCX 在文末按顺序附上本任务的图片。导出文件为明文，下载后请在目标应用中检查排版。</p>}
    {artifact.finishReason && <p className="mt-3 text-sm text-ink-secondary" aria-label="文档生成状态">{finishLabel(artifact.finishReason)}{artifact.finishReason !== 'stop' ? '。导出会附带此生成状态说明。' : ''}</p>}
    {artifact.id !== ordered[0].id && artifact.content === ordered[0].content && <p className="mt-2 text-xs text-ink-secondary">此版本与最新版本内容相同，无需恢复。</p>}
    {comparing && !editing && <ArtifactComparison key={artifact.id} versions={ordered} target={artifact} />}
    {restorePlan && <section aria-label="确认版本恢复" className="mt-4 rounded border border-line p-3">
      <p className="text-sm">将版本 {restorePlan.sourceVersion} 的完整内容恢复为版本 {restorePlan.nextVersion}，现有全部版本继续保留。仅在本机保存，不调用模型。</p>
      <div className="mt-3 flex flex-wrap gap-2"><button className="work-command" disabled={busy} onClick={() => void restore()}>{busy ? '恢复中…' : '确认恢复'}</button>
        <button className="work-command" disabled={busy} onClick={() => setRestorePlan(null)}>取消恢复</button></div>
    </section>}
    {editing && <div className="mt-4">
      <label className="work-label">{editorLabel}<textarea ref={editor} aria-label={editorLabel} className="work-input min-h-80 resize-y font-mono" value={draft} disabled={busy} maxLength={1000000} onChange={e => setDraft(e.target.value)} /></label>
      {isWeb && task && <ImageAddresses task={task} insert={insertAddress} />}
      <p className="mt-2 text-xs text-ink-secondary">草稿尚未保存；切换任务、页签或锁定会丢弃草稿。</p>
      <div className="mt-3 flex gap-2"><button className="work-command" disabled={busy || !draft.trim()} onClick={() => void save()}><Save size={16} />{busy ? '保存中…' : '保存新版本'}</button>
        <button className="work-command" disabled={busy} onClick={() => { if (draft === artifact.content || window.confirm('放弃未保存的修改？')) { setEditing(false); setDraft(''); } }}>放弃修改</button></div>
    </div>}
    {error && <p role="alert" className="mt-3 text-sm text-danger">{error}</p>}
    {notice && <p role="status" className="mt-3 text-sm text-ink-secondary">{notice}</p>}
  </article>;
}
