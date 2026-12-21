/**
 * 文件上传区组件
 *
 * 作用：
 *   提供点击上传和拖拽上传两种方式。
 *   支持文件类型校验、大小校验、上传进度显示。
 *   支持上传取消（通过 AbortController 中断上传请求）。
 *
 * 使用方式：
 *   <UploadZone folderId={currentFolderId} />
 */

import { createPortal } from 'react-dom';
import { useState, useRef, useEffect } from "react";
import { UploadCloud, File as FileIcon, X, Copy, RefreshCw, Layers } from "lucide-react";
import { Button, Modal } from "@/components/common";
import { useDocumentStore } from "@/store/documentStore";
import { useToastStore } from "@/store/toastStore";
import { SUPPORTED_FILE_TYPES, MAX_FILE_SIZE } from "@/utils/constants";
import { formatFileSize } from "@/utils/format";
import { confirmUpload } from "@/api/document";
import { HttpClientError } from "@/api/client";
import { cn } from "@/lib/utils";
import type { DocumentScope, DocumentVisibility, ConflictResolution } from "@/types/document";

/** 上传中的文件状态 */
interface UploadingFile {
  id: string;
  /** 文件名 */
  name: string;
  /** 文件大小 */
  size: number;
  /** 上传进度（0-100） */
  progress: number;
  /** 上传状态 */
  status: "queued" | "uploading" | "success" | "error" | "cancelled";
  /** 错误信息 */
  error?: string;
  target: string;
  retry?: () => void;
}

/** 文件内容冲突信息（后端返回 FILE_HASH_CONFLICT 时填充） */
interface ConflictInfo {
  /** 触发冲突的文件对象 */
  file: File;
  /** 冲突的现有文档标题 */
  existingTitle: string;
  /** 后端建议的新名称 */
  suggestedName: string;
  /** 冲突的现有文档ID */
  documentId: number;
}

/** UploadZone 组件属性 */
interface UploadZoneProps {
  /** 当前分支ID */
  folderId?: number | null;
  /**
   * 当前文档范围（修复问题3a：上传时根据 scope 派生 visibility）
   * - public：上传到公共文档库（visibility=public，非管理员会被后端降级为 private）
   * - mine / accessible：上传到个人文档库（visibility=private）
   */
  scope?: DocumentScope;
  organizationId?: number;
  /** 是否紧凑模式（在工具栏中使用） */
  compact?: boolean;
  dropTarget?: HTMLDivElement | null;
  organizationName?: string;
}

/** UploadZone 组件 */
export function UploadZone({ folderId, scope, organizationId, compact = false, dropTarget, organizationName }: UploadZoneProps) {
  const { uploadDocument, loadDocuments } = useDocumentStore();
  const toast = useToastStore();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploadingFiles, setUploadingFiles] = useState<UploadingFile[]>([]);
  // 文档重名/重传修复：内容冲突对话框状态
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const decision = useRef<(resolution?: ConflictResolution) => void>();
  const queue = useRef<Promise<void>>();
  useEffect(() => {
    const controllers = abortControllersRef.current;
    return () => { controllers.forEach(controller => controller.abort()); decision.current?.(); };
  }, []);

  // 存储每个文件上传对应的 AbortController，用于取消上传
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());

  /** 校验文件是否合法
   * @param file - 文件对象
   * @returns 错误信息，合法则返回 null
   */
  function validateFile(file: File): string | null {
    // 获取扩展名（小写）
    const ext = file.name.substring(file.name.lastIndexOf(".")).toLowerCase();
    if (!SUPPORTED_FILE_TYPES.includes(ext)) {
      return `不支持的文件类型: ${ext}`;
    }
    if (file.size > MAX_FILE_SIZE) {
      return `文件过大: ${formatFileSize(file.size)}，最大支持 ${formatFileSize(MAX_FILE_SIZE)}`;
    }
    return null;
  }

  function cancelUpload(id: string) {
    const controller = abortControllersRef.current.get(id);
    if (!controller) { setUploadingFiles(prev => prev.filter(item => item.id !== id)); return; }
    controller.abort();
    setUploadingFiles(prev => prev.map(item => item.id === id ? { ...item, status: 'cancelled', error: undefined } : item));
  }
  function resolveConflict(resolution?: ConflictResolution) {
    decision.current?.(resolution); decision.current = undefined; setConflict(null);
  }
  function uploadFile(file: File, priorId?: string) {
    const error = validateFile(file);
    if (error) { toast.error('文件校验失败', error); return; }
    const id = priorId ?? crypto.randomUUID();
    if (abortControllersRef.current.has(id)) return;
    const controller = new AbortController();
    const { signal } = controller;
    abortControllersRef.current.set(id, controller);
    const visibility: DocumentVisibility = organizationId !== undefined ? 'organization' : scope === 'public' ? 'public' : 'private';
    const destination = organizationId !== undefined ? '组织 · ' + (organizationName || organizationId) : visibility === 'public' ? '公共' : '个人';
    const entry: UploadingFile = { id, name:file.name, size:file.size, progress:0, status:'queued',
      target:destination + (folderId ? ' · 分支 ' + folderId : ''), retry: () => uploadFile(file, id) };
    setUploadingFiles(prev => priorId ? prev.map(item => item.id === id ? entry : item) : [...prev, entry]);
    function patch(value: Partial<UploadingFile>) {
      if (!signal.aborted) setUploadingFiles(prev => prev.map(item => item.id === id ? { ...item, ...value } : item));
    }
    async function checkReceipt(): Promise<'accepted' | 'absent' | 'unknown'> {
      try { await confirmUpload(id, signal); }
      catch (err) { return err instanceof HttpClientError && err.status === 404 ? 'absent' : 'unknown'; }
      if (!signal.aborted) {
        patch({ status:'success', progress:100, error:undefined, retry:undefined });
        toast.success('服务器已确认接收', file.name);
        void loadDocuments();
        setTimeout(() => setUploadingFiles(prev => prev.filter(item => item.id !== id)), 3000);
      }
      return 'accepted';
    }
    // The retry closure retains the original folder, scope, File and idempotency key.

    const run = async () => {
      let resolution: ConflictResolution | undefined;
      let waits = 0;
      if (priorId && !signal.aborted) {
        const status = await checkReceipt();
        if (status === 'accepted') return;
        if (status !== 'absent') {
          patch({ status:'error', error:'暂时无法确认接收状态，未重复上传。请稍后重试或刷新列表核对。' });
          return;
        }
      }
      while (!signal.aborted) {
        patch({ status: 'uploading', progress: 0, error: undefined });
        try {
          await uploadDocument({ file, upload_id: id, visibility, folder_id: folderId ?? undefined,
            ...(organizationId !== undefined ? { organization_id: organizationId } : {}), conflict_resolution: resolution },
          progress => patch({ progress }), signal);
          if (signal.aborted) return;
          patch({ status: 'success', progress: 100 }); toast.success('上传成功', file.name);
          setTimeout(() => setUploadingFiles(prev => prev.filter(item => item.id !== id)), 3000);
          return;
        } catch (err) {
          if (signal.aborted) return;
          if (err instanceof HttpClientError && err.status === 429 && err.retryAfterMs && err.retryAfterMs <= 120000 && waits++ < 3) {
            const delay = err.retryAfterMs;
            patch({ status: 'queued', error: '队列已满，' + Math.ceil(delay / 1000) + ' 秒后重试' });
            await new Promise<void>(resolve => {
              const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
              const timer = setTimeout(done, delay); signal.addEventListener('abort', done, { once: true });
            });
            continue;
          }
          if (!resolution && err instanceof HttpClientError && err.status === 409) {
            const detail = (err.detail as { error?: { code?: string; document_id?: number; existing_title?: string; suggested_name?: string } })?.error;
            if (detail?.code === 'FILE_HASH_CONFLICT') {
              resolution = await new Promise<ConflictResolution | undefined>(resolve => {
                const cancel = () => resolveConflict();
                signal.addEventListener('abort', cancel, { once:true });
                decision.current = value => { signal.removeEventListener('abort', cancel); resolve(value); };
                setConflict({ file, existingTitle: detail.existing_title || file.name,
                  suggestedName: detail.suggested_name || file.name + ' (1)', documentId: detail.document_id || 0 });
              });
              if (!resolution) { patch({ status: 'cancelled' }); return; }
              continue;
            }
          }
          const unknown = !(err instanceof HttpClientError) || !err.status || err.status >= 500;
          if (unknown && (await checkReceipt() === 'accepted' || signal.aborted)) return;
          patch({ status: 'error', error: unknown ? '接收状态未知，请先刷新文档列表核对。' : err.message });
          toast.apiError('上传失败', err); return;
        }
      }
    };
    const job = (queue.current ? queue.current.then(run) : run()).finally(() => {
      abortControllersRef.current.delete(id);
      if (queue.current === job) queue.current = undefined;
    });
    queue.current = job;
  }

  /** 处理文件选择 */
  function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    files.forEach((file) => uploadFile(file));
    // 重置 input 以支持重复选择同一文件
    e.target.value = "";
  }

  /** 处理拖拽放置 */
  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const files = Array.from(e.dataTransfer.files);
    files.forEach((file) => uploadFile(file));
  }

  const dropArea = (
    <div
      onClick={() => fileInputRef.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={cn(
        "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed py-8 transition-colors",
        dragOver
          ? "border-brand bg-brand-light"
          : "border-line bg-surface hover:border-brand hover:bg-muted/50",
      )}
    >
      <UploadCloud
        className={cn(
          "h-8 w-8",
          dragOver ? "text-brand" : "text-ink-tertiary",
        )}
      />
      <div className="text-center">
        <p className="text-sm font-medium text-ink">
          点击上传或拖拽文件到此处
        </p>
        <p className="mt-0.5 text-xs text-ink-tertiary">
          支持 {SUPPORTED_FILE_TYPES.join("、")}，单个文件最大{" "}
          {formatFileSize(MAX_FILE_SIZE)}
        </p>
      </div>
    </div>
  );
  return (
    <>
      {compact ? <Button icon={<UploadCloud className="h-4 w-4" />} onClick={() => fileInputRef.current?.click()}>上传文档</Button> : dropArea}
      {compact && dropTarget && createPortal(dropArea, dropTarget)}
      <input ref={fileInputRef} type="file" multiple className="hidden" onChange={handleFileSelect} accept={SUPPORTED_FILE_TYPES.join(",")} />
      {uploadingFiles.length > 0 && <div className="max-h-56 w-full min-w-0 overflow-y-auto">
        <UploadProgressList files={uploadingFiles} onCancel={cancelUpload} />
      </div>}

      {/* 文档重名/重传修复：文件内容冲突对话框 */}
      <ConflictDialog
        open={!!conflict}
        conflict={conflict}
        resolving={false}
        onResolve={resolveConflict}
        onCancel={() => resolveConflict()}
      />
    </>
  );
}

/**
 * 文件内容冲突对话框
 *
 * 作用：
 *   当上传文件与现有活跃文档内容相同时（FILE_HASH_CONFLICT），
 *   弹出此对话框供用户选择处理方式：
 *   - 自动重命名（rename）：以新名称上传为独立文档
 *   - 覆盖旧文档（overwrite）：软删除冲突文档后上传新文档
 *   - 保留两者（keep_both）：直接上传，两份文档共存
 */
function ConflictDialog({
  open,
  conflict,
  resolving,
  onResolve,
  onCancel,
}: {
  open: boolean;
  conflict: ConflictInfo | null;
  resolving: boolean;
  onResolve: (resolution: ConflictResolution) => void;
  onCancel: () => void;
}) {
  if (!conflict) {
    return <Modal open={open} onClose={onCancel} title="文件内容冲突">{null}</Modal>;
  }

  const options: {
    value: ConflictResolution;
    label: string;
    description: string;
    icon: React.ReactNode;
    danger?: boolean;
  }[] = [
    {
      value: "rename",
      label: "自动重命名",
      description: `以「${conflict.suggestedName}」作为新文档上传，保留原文档`,
      icon: <Copy className="h-4 w-4 text-brand" />,
    },
    {
      value: "overwrite",
      label: "覆盖旧文档",
      description: `软删除「${conflict.existingTitle}」及其检索数据，上传新文档替代`,
      icon: <RefreshCw className="h-4 w-4 text-warning" />,
      danger: true,
    },
    {
      value: "keep_both",
      label: "保留两者",
      description: "直接上传新文档，两份文档共存（内容相同）",
      icon: <Layers className="h-4 w-4 text-ink-secondary" />,
    },
  ];

  return (
    <Modal
      open={open}
      onClose={onCancel}
      title="文件内容冲突"
      disableBackdropClose={resolving}
    >
      <div className="space-y-3">
        <p className="text-sm text-ink-secondary">
          上传的文件「{conflict.file.name}」与现有文档「{conflict.existingTitle}」内容相同。请选择处理方式：
        </p>
        <div className="space-y-2">
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              disabled={resolving}
              onClick={() => onResolve(option.value)}
              className={cn(
                "flex w-full items-start gap-3 rounded-lg border p-3 text-left transition-colors",
                "border-line bg-surface hover:border-brand hover:bg-muted/50",
                "disabled:cursor-not-allowed disabled:opacity-50",
                option.danger && "hover:border-warning",
              )}
            >
              <span className="mt-0.5 shrink-0">{option.icon}</span>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-ink">{option.label}</p>
                <p className="mt-0.5 text-xs text-ink-tertiary">
                  {option.description}
                </p>
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className="mt-4 flex justify-end">
        <Button variant="ghost" onClick={onCancel} disabled={resolving}>
          取消上传
        </Button>
      </div>
    </Modal>
  );
}

/** 上传进度列表组件 */
function UploadProgressList({
  files,
  onCancel,
}: {
  files: UploadingFile[];
  onCancel: (fileName: string) => void;
}) {
  return (
    <div className="space-y-2">
      {files.map((file) => (
        <div
          key={file.id}
          className="flex items-center gap-3 rounded-lg border border-line bg-surface px-3 py-2"
        >
          <FileIcon className="h-4 w-4 shrink-0 text-ink-tertiary" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between">
              <span className="truncate text-xs font-medium text-ink">
                {file.name}
              </span>
              <span className="ml-2 text-xs text-ink-tertiary">
                {file.status === 'queued' && '排队中'}
                {file.status === "uploading" && `${file.progress}%`}
                {file.status === "success" && "完成"}
                {file.status === "error" && "失败"}
                {file.status === "cancelled" && "已取消"}
              </span>
            </div>
            <span className="block truncate text-xs text-ink-secondary">{file.target}</span>
            {file.error && <p className="text-xs text-ink-secondary">{file.error}</p>}
            {/* 进度条 */}
            <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
              <div
                className={cn(
                  "h-full rounded-full transition-all duration-200",
                  file.status === "error" && "bg-danger",
                  file.status === "success" && "bg-success",
                  file.status === "cancelled" && "bg-ink-tertiary",
                  file.status === "uploading" && "bg-brand",
                )}
                style={{ width: `${file.progress}%` }}
              />
            </div>
          </div>
          {file.status === 'error' && file.retry && <button type="button" className="work-command" aria-label={'重试上传 ' + file.name} onClick={file.retry}>重试</button>}
          {file.status !== "success" && (
            <button
              onClick={() => onCancel(file.id)}
              className={cn(
                "flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center",
                "rounded text-ink-tertiary transition-colors",
                "hover:bg-muted hover:text-danger",
                "touch-manipulation",
              )}
              aria-label={file.status === "error" || file.status === "cancelled" ? `清除记录 ${file.name}` : `取消上传 ${file.name}`}
              title={file.status === 'error' || file.status === 'cancelled' ? '清除记录' : '取消上传'}
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
