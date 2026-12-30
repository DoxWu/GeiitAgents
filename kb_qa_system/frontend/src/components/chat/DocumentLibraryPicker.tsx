import { DocumentScope } from '@/components/documents/DocumentScope';
/**
 * 文档库选择器弹窗
 *
 * 作用：
 *   在聊天页面中，让用户从个人文档库/公共文档库中选择已处理完成的文档，
 *   复用其已清洗的全文内容进行文档对话，无需重新上传。
 *
 * 功能：
 *   - 弹窗形式展示文档列表（仅 status=completed）
 *   - 支持按标题搜索
 *   - 显示文件图标、名称、大小、质量分
 *   - 分页加载更多
 *   - 点击文档即触发选择回调
 *
 * 使用方式：
 *   <DocumentLibraryPicker
 *     open={isOpen}
 *     onClose={() => setOpen(false)}
 *     onSelect={(docId) => handleSelect(docId)}
 *   />
 */

import { useState, useEffect } from "react";
import type { OrganizationSummary } from '@/api/organizations';
import type { DocumentScope as DocumentScopeValue } from '@/types/document';
import { DocumentScopeSelect } from '@/components/documents/DocumentScopeSelect';
import { Search, Loader2, FileText } from "lucide-react";
import { Modal, Spinner, EmptyState } from "@/components/common";
import { cn } from "@/lib/utils";
import { getFileIcon } from "@/utils/fileType";
import { getDocuments } from "@/api/document";
import type { DocumentResponse } from "@/types/document";

/** DocumentLibraryPicker 组件属性 */
interface DocumentLibraryPickerProps {
  organizations?: OrganizationSummary[];
  initialScope?: DocumentScopeValue;
  membershipPending?: boolean;
  membershipError?: boolean;
  refresh?: () => void;
  /** 是否打开 */
  open: boolean;
  /** 关闭回调 */
  onClose: () => void;
  /** 选择文档回调（传入 document_id） */
  onSelect: (documentId: number) => void;
}

/** 每页加载文档数量 */
const PAGE_SIZE = 20;

/** DocumentLibraryPicker 组件 */
export function DocumentLibraryPicker(props: DocumentLibraryPickerProps) {
  return props.open ? <OpenPicker {...props} /> : null;
}

function OpenPicker({ open, onClose, onSelect, organizations = [], initialScope = 'accessible',
  membershipPending, membershipError, refresh }: DocumentLibraryPickerProps) {
  const [scope, setScope] = useState<DocumentScopeValue>(initialScope);
  const [searchTerm, setSearchTerm] = useState('');
  const [retry, setRetry] = useState(0);
  const [cursor, setCursor] = useState<{ query: string; id: number }>();
  const [documents, setDocuments] = useState<DocumentResponse[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [next, setNext] = useState<number | null>(null);
  const unavailable = scope.startsWith('organization:') && !organizations.some(o => 'organization:' + o.id === scope);
  const memberships = organizations.map(o => o.id).sort((a, b) => a - b).join(',');
  const query = JSON.stringify([scope, searchTerm, memberships, retry]);
  const [loadedQuery, setLoadedQuery] = useState('');
  const first = loadedQuery !== query;
  const hasMore = next !== null && documents.length < total;
  const loadingMore = !first && loading;

  function formatFileSize(bytes: number): string {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }
  const anchor = cursor?.query === query ? cursor.id : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    setError('');
    setLoading(true);
    if (!anchor) { setDocuments([]); setNext(null); setTotal(0); setCursor(undefined); }
    if (unavailable) return () => controller.abort();
    const request = async () => {
      try {
        const data = await getDocuments({
          status: 'completed', scope, search: searchTerm.trim() || undefined,
          page_size: PAGE_SIZE, cursor: anchor, sort_by: 'updated_at', sort_order: 'desc',
        }, signal);
        if (signal.aborted) return;
        if (anchor && data.next_cursor === anchor) throw new Error('分页位置未前进，请重新加载。');
        setDocuments(current => {
          if (!anchor) return data.items;
          return [...new Map([...current, ...data.items].map(doc => [doc.id, doc])).values()];
        });
        setTotal(data.total);
        setNext(data.next_cursor ?? null);
      } catch (reason) {
        if (signal.aborted) return;
        setDocuments([]); setNext(null); setTotal(0);
        const denied = (reason as { status?: number })?.status === 403;
        setError(denied ? '文档访问资格已变化，请重新选择范围。' : '无法读取本页文档，请从第一页重试。');
        if (denied) refresh?.();
      } finally {
        if (!signal.aborted) { setLoading(false); setLoadedQuery(query); }
      }
    };
    const timer = setTimeout(() => void request(), searchTerm.trim() && !anchor ? 300 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [anchor, query, scope, searchTerm, unavailable, refresh]);

  function handleSelect(doc: DocumentResponse) {
    onSelect(doc.id);
    onClose();
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="从文档库选择文档"
      bodyClassName="p-0"
    >
      {/* 搜索栏 */}
      <div className="grid gap-2 border-b border-line px-4 py-3">
        <div className="flex items-end gap-2">
          <DocumentScopeSelect value={scope} onChange={setScope} organizations={organizations} label="选文范围" pending={membershipPending} />
          {refresh && <button type="button" className="work-command" onClick={() => { refresh(); setRetry(n => n + 1); }}>刷新范围</button>}
        </div>
        {membershipError && <p className="text-xs text-danger">组织列表暂时无法加载，请刷新范围。</p>}
        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-tertiary" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            maxLength={200}
            aria-label="搜索可问答文档"
            placeholder="搜索标题或原始文件名"
            className={cn(
              "w-full rounded-md border border-line bg-surface py-2 pl-9 pr-3",
              "text-sm text-ink placeholder:text-ink-tertiary",
              "focus:border-brand focus:outline-none",
            )}
            autoFocus
          />
        </div>
      </div>

      {/* 文档列表 */}
      <div className="max-h-[400px] overflow-y-auto">
        {unavailable ? <p role="status" className="p-4 text-sm text-ink-secondary">
          {membershipPending ? '正在核对组织成员资格…' : '此组织已不可用，请重新选择选文范围。'}
        </p> : first || (loading && !anchor) ? (
          <div className="flex items-center justify-center py-12">
            <Spinner className="h-6 w-6 text-brand" />
          </div>
        ) : error ? (
          <div className="px-4 py-8 text-center text-sm text-danger">
            {error}
            <button
              onClick={() => setRetry(n => n + 1)}
              className="mt-2 block w-full text-brand hover:underline"
            >
              点击重试
            </button>
          </div>
        ) : documents.length === 0 ? (
          <EmptyState
            icon={<FileText className="h-6 w-6" />}
            title={searchTerm ? "未找到匹配的文档" : "暂无可用文档"}
            description={
              searchTerm
                ? "尝试更换搜索关键词"
                : "文档库中暂无已处理完成的文档，请先上传并等待处理完成"
            }
            className="py-8"
          />
        ) : (
          <>
            <p className="px-4 pt-2 text-xs text-ink-secondary">已显示 {documents.length} / {total} 份可问答文档</p>
            {documents.map((doc) => {
              const IconComp = getFileIcon(doc.file_type);
              return (
                <button
                  key={doc.id}
                  onClick={() => handleSelect(doc)}
                  className={cn(
                    "flex w-full items-center gap-3 border-b border-line px-4 py-3",
                    "text-left transition-colors hover:bg-muted/50",
                  )}
                >
                  {/* 文件类型图标 */}
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted">
                    <IconComp className="h-4 w-4 text-brand" />
                  </div>

                  {/* 文档信息 */}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-ink">
                      {doc.title || doc.file_name}
                    </p>
                    <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-tertiary">
                      <span>{doc.file_type}</span>
                      <span>·</span>
                      <span>{formatFileSize(doc.file_size)}</span>
                      {doc.chunk_count > 0 && (
                        <>
                          <span>·</span>
                          <span>{doc.chunk_count} 块</span>
                        </>
                      )}
                      <DocumentScope doc={doc} />
                    </div>
                  </div>

                  {/* 质量分 */}
                  {doc.quality_score !== null && doc.quality_score > 0 && (
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2 py-0.5 text-xs",
                        doc.quality_score >= 70
                          ? "bg-green-50 text-success"
                          : doc.quality_score >= 40
                            ? "bg-amber-50 text-warning"
                            : "bg-red-50 text-danger",
                      )}
                    >
                      {Math.round(doc.quality_score)}分
                    </span>
                  )}
                </button>
              );
            })}

            {/* 加载更多 */}
            {hasMore && (
              <button
                onClick={() => { if (next) setCursor({ query, id: next }); }}
                disabled={loadingMore}
                className={cn(
                  "flex w-full items-center justify-center gap-2 py-3",
                  "text-sm text-brand hover:bg-muted/50",
                  "disabled:cursor-not-allowed disabled:opacity-60",
                )}
              >
                {loadingMore && <Loader2 className="h-4 w-4 animate-spin" />}
                {loadingMore ? "加载中..." : "加载更多"}
              </button>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
