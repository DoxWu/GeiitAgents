import { useEffect, useRef, useState } from 'react';
import { FileUp } from 'lucide-react';
import { Button } from '@/components/common';
import { HttpClientError } from '@/api/client';
import { confirmUpload, getDocumentDetail, getExtracted, replaceDocument, requestQualityReview } from '@/api/document';
import { useAuthStore } from '@/store/authStore';
import { useDocumentStore } from '@/store/documentStore';
import { useToastStore } from '@/store/toastStore';
import { SUPPORTED_FILE_TYPES } from '@/utils/constants';
import { formatDate, formatFileSize, getStatusLabel } from '@/utils/format';
import type { DocumentResponse } from '@/types/document';
import { documentScope } from './scopeLabel';
import { validateDocumentFile } from './validateDocumentFile';

type Operation = 'request' | 'extract' | 'open' | 'replace' | 'confirm';
type Selection = { file: File; receipt: string; uncertain: boolean };

export function DocumentQualityPanel({ doc }: { doc: DocumentResponse }) {
  const { openPreview, loadDocuments } = useDocumentStore();
  const member = useAuthStore(state => state.user?.user_type === 'regular');
  const toast = useToastStore();
  const [extract, setExtract] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState<Operation | null>(null);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const active = useRef<AbortController | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => () => { active.current?.abort(); }, []);

  const low = doc.status === 'low_quality';
  const reviewable = low || doc.status === 'failed';
  const candidate = doc.is_replacement || !!doc.supersedes_document_id;
  const canReplace = doc.can_manage && reviewable && !candidate && !doc.replacement_id;
  const canRequest = low && member && !doc.can_manage && !candidate && !doc.quality_requested_at;

  function choose(file?: File) {
    if (!file || active.current) return;
    const issue = validateDocumentFile(file);
    setMessage(issue ?? '');
    setProgress(0);
    setSelection(issue ? null : { file, receipt: crypto.randomUUID(), uncertain: false });
  }

  async function run(action: Operation, targetId?: number) {
    if (active.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    active.current = controller;
    setBusy(action);
    setMessage('');
    try {
      if (action === 'extract') {
        const content = await getExtracted(doc.id, signal);
        if (!signal.aborted) setExtract(content);
        return;
      }
      if (action === 'open' && targetId) {
        const other = await getDocumentDetail(targetId, signal);
        if (!signal.aborted) {
          openPreview(other);
          if (targetId === doc.id) void loadDocuments();
        }
        return;
      }
      if (action === 'request') {
        const updated = await requestQualityReview(doc.id, signal);
        if (signal.aborted) return;
        openPreview(updated);
        toast.success('已提交，管理者可在质量请求中查看。');
        void loadDocuments();
        return;
      }
      if (!selection || !canReplace) return;
      const { file, receipt } = selection;
      setProgress(0);
      const next = action === 'confirm'
        ? await confirmUpload(receipt, signal)
        : await replaceDocument(doc, file, receipt, setProgress, signal);
      if (signal.aborted) return;
      if (!next?.id) throw new Error('未收到文档信息');
      openPreview(next);
      void loadDocuments();
      if (next.status === 'completed') toast.success('文档已替换，可用于问答。');
      else toast.success('已收到替换件，处理达标后将自动替换原件。');
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof HttpClientError ? error.status : 0;
      if (action === 'confirm' && status === 404 && selection) {
        setSelection({ ...selection, uncertain: false });
        setMessage('暂未找到上传记录。可用同一回执重试，或稍后刷新核对。');
      } else if (selection && (action === 'confirm' || (action === 'replace' && (!status || status >= 500 || status === 408)))) {
        setSelection({ ...selection, uncertain: true });
        setMessage('暂时无法确认是否已接收。请先查询上传结果，查询不会重传文件。');
      } else {
        toast.apiError('文档操作失败', error);
        if ([403, 404, 409].includes(status)) void loadDocuments();
      }
    } finally {
      if (!signal.aborted) {
        active.current = null;
        setBusy(null);
      }
    }
  }

  const processing = doc.status === 'pending' || doc.status === 'processing';
  if (!processing && !reviewable && !doc.quality_requested_at && !candidate && !doc.replacement_id) return null;
  return (
    <section aria-label="文档质量处理" className="mt-4 space-y-3 rounded-lg border border-line bg-muted p-3 text-sm text-ink">
      {low && <p>文件已解析，暂不可用于问答。</p>}
      {doc.quality_requested_at && (
        <p className="text-xs text-brand">{doc.can_manage ? '收到质量请求' : '已请求处理'} · {formatDate(doc.quality_requested_at)}</p>
      )}
      {canRequest && (
        <Button size="sm" variant="secondary" disabled={!!busy} loading={busy === 'request'} onClick={() => void run('request')}>
          请求管理者处理
        </Button>
      )}
      {doc.can_manage && low && (
        <div>
          <button type="button" aria-expanded={extract !== null} disabled={!!busy} className="text-brand hover:underline"
            onClick={() => extract !== null ? setExtract(null) : void run('extract')}>
            {busy === 'extract' ? '正在读取…' : extract !== null ? '收起提取内容' : '查看提取内容'}
          </button>
          {extract !== null && (
            <div className="mt-2">
              <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words rounded border border-line bg-surface p-2 font-sans text-xs leading-relaxed text-ink">
                {extract.trim() ? extract : '没有提取到正文，请更换清晰的文件。'}
              </pre>
              {extract.length >= 100000 && <p className="mt-1 text-xs text-ink-secondary">仅显示前 10 万字。</p>}
            </div>
          )}
        </div>
      )}
      {processing && <button type="button" className="text-xs text-brand hover:underline" disabled={!!busy}
        onClick={() => void run('open', doc.id)}>{busy === 'open' ? '正在刷新…' : '刷新处理状态'}</button>}
      {candidate && (
        <div className="space-y-2">
          <p>这是替换件，原件已保留。{reviewable
            ? doc.can_manage && '可以重新处理，或移除替换件后回到原件重新选择。'
            : '通过质量检查后将自动替换原件。'}</p>
          {doc.supersedes_document_id && <Button size="sm" variant="secondary" disabled={!!busy}
            onClick={() => void run('open', doc.supersedes_document_id!)}>查看原件</Button>}
        </div>
      )}
      {doc.replacement_id && (
        <div className="space-y-2">
          <p>替换件：{getStatusLabel(doc.replacement_status ?? 'pending')}。新文件可用于问答后才会替换原件。</p>
          <Button size="sm" variant="secondary" disabled={!!busy}
            onClick={() => void run('open', doc.replacement_id!)}>查看替换件</Button>
        </div>
      )}
      {canReplace && (
        <div className="space-y-2">
          <p className="text-xs leading-relaxed text-ink-secondary">
            上传至{documentScope(doc)}。保留原件的标题、所有者和分支，可用于问答后才会替换原件。
          </p>
          <input type="file" className="hidden" ref={picker} aria-label="选择替换文件" accept={SUPPORTED_FILE_TYPES.join(',')}
            onChange={event => { choose(event.target.files?.[0]); event.target.value = ''; }} />
          {selection && <p className="break-all text-xs">新文件：{selection.file.name} · {formatFileSize(selection.file.size)}</p>}
          <div className="flex flex-wrap gap-2">
            {!selection?.uncertain && <Button variant="secondary" size="sm" icon={<FileUp className="h-4 w-4" />}
              disabled={!!busy} onClick={() => picker.current?.click()}>{selection ? '重选文件' : '选择替换文件'}</Button>}
            {selection && <Button size="sm" disabled={!!busy} loading={busy === 'confirm' || busy === 'replace'}
              onClick={() => void run(selection.uncertain ? 'confirm' : 'replace')}>
              {selection.uncertain ? '查询上传结果' : busy === 'replace' ? '上传中 ' + progress + '%' : '确认替换'}
            </Button>}
          </div>
          {message && <p role="status" className="text-xs text-ink-secondary">{message}</p>}
        </div>
      )}
    </section>
  );
}
