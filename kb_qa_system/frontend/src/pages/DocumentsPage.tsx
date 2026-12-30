/**
 * 文档管理主页面
 *
 * 作用：
 *   知识库管理系统的核心页面，采用三栏布局：
 *   - 左侧：文档库分支侧边栏
 *   - 中间：文档列表区（含搜索、排序、上传）
 *   - 右侧：文档预览面板（按需展开）
 *
 * 使用方式：
 *   <DocumentsPage />  // 由路由 /documents 渲染
 */

import { useEffect, useRef, useState } from "react";
import { useMemberOrganizations } from '@/hooks/useMemberOrganizations';
import { DocumentScopeSelect } from '@/components/documents/DocumentScopeSelect';
import { useParams } from "react-router-dom";
import { Menu, Globe, Lock, CheckSquare } from "lucide-react";
import { Sidebar } from "@/components/documents/Sidebar";
import { DocumentList } from "@/components/documents/DocumentList";
import { DocumentPreview } from "@/components/documents/DocumentPreview";
import { SearchBar } from "@/components/documents/SearchBar";
import { DocumentFilters } from "@/components/documents/DocumentFilters";
import { SortDropdown } from "@/components/documents/SortDropdown";
import { UploadZone } from "@/components/documents/UploadZone";
import { Pagination } from "@/components/documents/Pagination";
import { StatsPanel } from "@/components/documents/StatsPanel";
import { UrlImportModal } from "@/components/documents/UrlImportModal";
import { BatchActionBar } from "@/components/documents/BatchActionBar";
import { Button } from "@/components/common/Button";
import { useDocumentStore } from "@/store/documentStore";
import { useAuthStore } from "@/store/authStore";
import { cn } from "@/lib/utils";

/** DocumentsPage 组件 */
export default function DocumentsPage() {
  const {
    folders,
    currentFolderId,
    currentScope,
    selectScope,
    refreshAccess,
    error,
    loading,
    searchKeyword,
    documentFilters,
    documents,
    total,
    page,
    pageSize,
    selectionMode,
    enterSelectionMode,
    loadFolders,
    loadDocuments,
    selectFolder,
    setPage,
    clearView,
  } = useDocumentStore();

  // 获取当前登录用户（用于判断游客身份）
  // 作用：guest 用户无权上传/导入文档，需隐藏上传入口并提示
  const { user } = useAuthStore();
  const isGuest = user?.user_type === "guest";
  const memberships = useMemberOrganizations(isGuest ? undefined : user?.id, user?.is_superuser);
  const uploadOrganizations = user?.is_superuser ? memberships.adminTargets : memberships.items;
  const [dropTarget, setDropTarget] = useState<HTMLDivElement | null>(null);
  const [destination, setDestination] = useState({ owner: user?.id, value: 'private' });
  const target = destination.owner === user?.id ? destination.value : 'private';
  const targetOrganizationId = target.startsWith('organization:') ? Number(target.slice('organization:'.length)) : undefined;
  const targetOrg = uploadOrganizations.find(o => o.id === targetOrganizationId);
  const invalidTarget = targetOrganizationId !== undefined ? !targetOrg : target === 'public' && !user?.is_superuser;
  const targetName = invalidTarget ? '目标不可用，请重新选择' : targetOrg ? '组织 · ' + targetOrg.name : target === 'public' ? '公共文档库' : '个人文档库';
  const scopeOrg = memberships.items.find(o => 'organization:' + o.id === currentScope);
  const unavailableScope = currentScope.startsWith('organization:') && memberships.ready && !scopeOrg;
  const access = memberships.ready ? JSON.stringify([user?.id, memberships.failed, memberships.items.map(o => [o.id, o.role])]) : '';
  const previousAccess = useRef('');

  // 从 URL 读取 folderId 参数（支持 /documents/:folderId 路由）
  const { folderId } = useParams<{ folderId: string }>();

  // 移动端侧边栏折叠状态
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // URL 导入弹窗状态
  const [urlImportOpen, setUrlImportOpen] = useState(false);

  // 加载分支列表
  // 修复问题三：依赖 user?.id 确保账户切换时重新加载分支列表。
  // 原实现 useEffect([]) 仅在挂载时执行，若 loadFolders 静默失败或
  // 组件因 React 复用未重新挂载，用户切换账户后分支列表不会刷新。
  // 依赖 user?.id：用户登录时 user 从 null → 有值，触发重新加载。
  useEffect(() => {
    if (user?.id) {
      loadFolders();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  useEffect(() => {
    if (!access) return;
    if (unavailableScope) clearView();
    else if (previousAccess.current && previousAccess.current !== access) refreshAccess();
    previousAccess.current = access;
  }, [access, refreshAccess, clearView, unavailableScope]);

  // URL folderId 变化时，同步选中分支并加载文档
  // E3-03: 仅依赖 URL 参数 folderId 变化触发。
  // currentFolderId/selectFolder/loadDocuments 来自 store，
  // 引用稳定但 lint 无法识别；加入依赖会导致 URL 变化时重复触发。
  useEffect(() => {
    if (folderId !== undefined) {
      const id = Number(folderId);
      if (!Number.isNaN(id) && id !== currentFolderId) {
        selectFolder(id);
        return;
      }
    } else if (currentFolderId !== null && folderId === undefined) {
      // 从 /documents/:folderId 回到 /documents 时，清除分支选择
      selectFolder(null);
      return;
    }
    // 正常加载文档列表
    loadDocuments();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderId]);

  // 离开时清空预览、选择和轮询。保留筛选条件，回来后重新核对访问权。
  useEffect(() => clearView, [clearView]);

  /** 当前分支名称（修复 Issue 8：根据范围显示不同标题） */
  const scopeLabels: Record<string, string> = {
    accessible: "全部文档",
    mine: "我上传的",
    private: "个人文档库",
    public: "公共文档库",
  };
  // folder_id=0 表示"未分类"虚拟分支
  const currentFolderName =
    currentFolderId !== null
      ? currentFolderId === 0
        ? "未分类"
        : folders.find((f) => f.id === currentFolderId)?.name || "文档库"
      : scopeLabels[currentScope] || (scopeOrg ? '组织 · ' + scopeOrg.name : '组织文档库');

  /** 是否为空列表（显示完整上传区） */
  const hasActiveFilters = Boolean(searchKeyword.trim()) || Object.values(documentFilters).some(Boolean);
  const showFullUploadZone = !unavailableScope && !loading && !error && documents.length === 0 && total === 0 && !hasActiveFilters;

  return (
    <div className="flex h-screen overflow-hidden bg-canvas">
      {/* 侧边栏 - 桌面端固定，移动端抽屉 */}
      <div
        className={cn(
          "fixed inset-0 z-50 lg:static lg:z-auto",
          sidebarOpen ? "block" : "hidden lg:block",
        )}
      >
        {/* 移动端遮罩 */}
        {/* 修复：bg-black/50 在高缩放比例下仍与背景过度融合，提升至 bg-black/70 确保侧边栏清晰分离 */}
        {sidebarOpen && (
          <div
            className="absolute inset-0 bg-black/70 lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}
        {/* 修复：wrapper 添加 bg-surface 确保侧边栏区域完全不透明，不依赖内部 aside 的背景 */}
        {/* 移动端优化：添加 mobile-solid-bg，在 <768px 时强制纯白/纯黑背景 */}
        <div className="relative h-full w-60 bg-surface mobile-solid-bg">
          <Sidebar
            collapsed={!sidebarOpen}
            onCollapse={() => setSidebarOpen(false)}
          />
        </div>
      </div>

      {/* 主内容区 */}
      <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {/* 顶部工具栏 */}
        <header className="shrink-0 border-b border-line bg-surface px-4 py-3 lg:px-6">
          <div className="flex flex-wrap items-center gap-2 sm:gap-3">
            {/* 移动端菜单按钮 */}
            <button
              onClick={() => setSidebarOpen(true)}
              className="rounded p-1.5 text-ink-secondary hover:bg-muted lg:hidden"
              aria-label="打开侧边栏"
            >
              <Menu className="h-5 w-5" />
            </button>

            {/* 页面标题 */}
            <div className="flex min-w-0 max-w-full items-center gap-2">
              <h1 className="truncate text-base font-semibold text-ink" title={currentFolderName}>
                {currentFolderName}
              </h1>
              {total > 0 && (
                <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-ink-secondary">
                  {total}
                </span>
              )}
            </div>

            {/* 搜索框 */}
            <div className="ml-auto hidden sm:block">
              <SearchBar />
            </div>

            {/* 排序 */}
            <SortDropdown />


            {/* 多选按钮（有文档时显示，多选模式下隐藏） */}
            {!selectionMode && documents.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                icon={<CheckSquare className="h-4 w-4" />}
                onClick={enterSelectionMode}
              >
                多选
              </Button>
            )}

            {/* 上传按钮 / 游客无权提交提示 */}
            {isGuest ? (
              <span
                className="flex items-center gap-1.5 rounded-md bg-muted px-3 py-1.5 text-xs text-ink-secondary"
                title="游客账号无权上传文档，请注册账号后使用"
              >
                <Lock className="h-3.5 w-3.5" />
                游客无权提交
              </span>
            ) : (
              <UploadZone
                key={user?.id}
                folderId={currentFolderId}
                scope={target === 'public' ? 'public' : 'private'}
                disabled={invalidTarget}
                organizationId={targetOrganizationId}
                organizationName={targetOrg?.name}
                dropTarget={dropTarget}
                compact
              />
            )}

            {/* URL 导入按钮（游客隐藏） */}
            {!isGuest && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Globe className="h-4 w-4" />}
                disabled={invalidTarget}
                onClick={() => setUrlImportOpen(true)}
              >
                URL 导入
              </Button>
            )}
          </div>

          <div className="mt-3 flex flex-wrap items-end gap-2">
            <DocumentScopeSelect label="列表范围" value={currentScope} organizations={memberships.items}
              guest={isGuest} pending={!memberships.ready} onChange={selectScope} />
            {!isGuest && <label className="work-label min-w-0 flex-1 text-xs">
              上传与导入目标
              <select aria-label="上传与导入目标" className="work-input w-full min-w-0" value={target}
                onChange={e => setDestination({ owner: user?.id, value: e.target.value })}>
                <option value="private">个人文档库</option>
                {user?.is_superuser && <option value="public">公共文档库</option>}
                {uploadOrganizations.map(item => <option key={item.id} value={'organization:' + item.id}>组织 · {item.name}</option>)}
                {invalidTarget && <option disabled value={target}>目标已不可用</option>}
              </select>
            </label>}
            {!isGuest && <button type="button" className="work-command" disabled={loading}
              onClick={() => { memberships.refresh(); if (!unavailableScope) refreshAccess(); }}>刷新范围</button>}
          </div>
          {memberships.failed && <p className="mt-1 text-xs text-danger">无法读取组织成员资格，请刷新范围。</p>}
          {memberships.targetsFailed && <p className="mt-1 text-xs text-danger">无法读取组织上传目标，请刷新范围。</p>}
          {invalidTarget && <p role="alert" className="mt-1 text-xs text-danger">请重新选择上传与导入目标。</p>}
          {!isGuest && !invalidTarget && currentScope !== 'accessible' && currentScope !== 'mine' && currentScope !== target &&
            <p className="mt-1 break-all text-xs text-ink-secondary">新文件将存入{targetName}，不在当前列表范围内。</p>}
          {/* 移动端搜索框 */}
          <div className="mt-2 sm:hidden">
            <SearchBar />
          </div>
          <div className="mt-3">
            <DocumentFilters showRequests={!isGuest} />
            <p className="mt-2 text-xs text-ink-tertiary">搜索匹配标题或原始文件名，不搜索正文；创建日期含起止当天，按服务端存储日期筛选。</p>
          </div>
        </header>

        {/* 文档列表区 */}
        <div className="flex-1 p-4 sm:min-h-64 sm:overflow-y-auto lg:p-6">
          {/* 空列表时显示完整上传区 / 游客无权提交提示 */}
          {unavailableScope ? (
            <p role="alert" className="p-4 text-sm text-danger">当前组织不可用，请重新选择列表范围或刷新成员资格。</p>
          ) : showFullUploadZone ? (
            isGuest ? (
              <div className="mx-auto max-w-2xl">
                <div className="flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed border-line bg-surface py-12 text-center">
                  <Lock className="h-10 w-10 text-ink-tertiary" />
                  <div>
                    <p className="text-sm font-medium text-ink">
                      游客账号无权提交文档
                    </p>
                    <p className="mt-1 text-xs text-ink-tertiary">
                      游客为只读账号，仅可浏览公共文档库并提问（限 20 次）。
                      <br />
                      如需上传文档，请注册正式账号后登录。
                    </p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mx-auto max-w-2xl" ref={setDropTarget} />
            )
          ) : (
            <div className="mx-auto max-w-4xl space-y-4">
              {/* 多选模式下的批量操作工具栏 */}
              {selectionMode && <BatchActionBar />}
              {/* 文档统计面板 */}
              {!error && <StatsPanel key={currentScope + access} scope={currentScope} />}
              <DocumentList />
              {/* 分页控件：文档总数超过每页数量时显示 */}
              {total > pageSize && (
                <Pagination
                  current={page}
                  pageSize={pageSize}
                  total={total}
                  onChange={setPage}
                />
              )}
            </div>
          )}
        </div>
      </main>

      {/* 文档预览面板 */}
      {!unavailableScope && <DocumentPreview />}

      {/* URL 导入弹窗 */}
      <UrlImportModal
        open={urlImportOpen}
        onClose={() => setUrlImportOpen(false)}
        folderId={currentFolderId}
        organizationId={targetOrganizationId}
        targetName={targetName + (currentFolderId ? ' · ' + currentFolderName : '')}
        disabled={invalidTarget}
        targetVisibility={target === 'public' ? 'public' : 'private'}
        onSuccess={() => loadDocuments()}
      />
    </div>
  );
}
