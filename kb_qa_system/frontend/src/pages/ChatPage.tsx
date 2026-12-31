/**
 * 聊天主页面
 *
 * 作用：
 *   知识库问答系统的核心交互页面，采用双栏布局：
 *   - 左侧：对话列表侧边栏（ChatSidebar）
 *   - 右侧：消息区域（消息列表 + 输入框）
 *
 * 功能：
 *   - 流式问答（SSE 打字机效果）
 *   - 对话历史切换
 *   - 新建对话
 *   - 自动滚动到底部
 *   - 移动端侧边栏折叠
 *   - 文档对话模式：上传文件后切换到文档对话，按文档长度和本轮选项提供全文或原文片段
 *
 * 使用方式：
 *   <ChatPage />  // 由路由 /chat 和 /chat/:conversationId 渲染
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useMemberOrganizations } from '@/hooks/useMemberOrganizations';
import type { DocumentScope } from '@/types/document';
import {
  Menu,
  MessageSquare,
  FileText,
  ChevronUp,
  ChevronDown,
} from "lucide-react";
import { ChatSidebar } from "@/components/chat/ChatSidebar";
import { MessageBubble } from "@/components/chat/MessageBubble";
import { ChatInput } from "@/components/chat/ChatInput";
import { DocumentLibraryPicker } from "@/components/chat/DocumentLibraryPicker";
import { EmptyState, Spinner } from "@/components/common";
import { temporaryId, useChatStore } from "@/store/chatStore";
import { useToastStore } from "@/store/toastStore";
import { useAuthStore } from "@/store/authStore";
import { cn } from "@/lib/utils";
import type { ChatMessage } from "@/types/chat";
import type { DocumentChatUploadResponse, DocumentExcerpt, ReadingChoice } from "@/types/documentChat";
import { defaultReading, readExcerpts, readingRequest } from '@/services/documentReading';
import { DocumentEvidence } from '@/components/chat/DocumentReading';
import { HttpClientError } from '@/api/client';
import * as documentChatApi from "@/api/documentChat";

interface DocChatMessage extends ChatMessage {
  excerpts?: DocumentExcerpt[];
}

/** ChatPage 组件 */
export default function ChatPage() {
  const {
    conversations,
    messages,
    streaming,
    streamingContent,
    streamingSources,
    loadingMessages,
    currentConversationId,
    documentReader,
    currentTitle: savedTitle,
    knowledgeScope = 'all',
    error,
    loadConversations,
    selectConversation,
    startNewConversation,
    sendMessage,
    regenerateMessage,
    stopStreaming,
    clearError,
  } = useChatStore();

  const { apiError, success: toastSuccess, error: toastError } = useToastStore();
  const { user } = useAuthStore();

  // 从 URL 读取 conversationId 参数（支持 /chat/:conversationId 路由）
  const { conversationId } = useParams<{ conversationId: string }>();

  // 移动端侧边栏折叠状态
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // 消息列表容器引用（用于自动滚动）
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  // 用户是否在滚动容器底部附近
  const [isAtBottom, setIsAtBottom] = useState(true);
  // 用户是否在滚动容器顶部附近（用于控制"移动到最顶部"按钮显隐）
  const [isAtTop, setIsAtTop] = useState(true);

  // ===== 文档对话状态 =====
  const [docConversationId, setDocConversationId] = useState<number | null>(null);
  const [inputVersion, setInputVersion] = useState(0);
  const [readerKind, setReaderKind] = useState<'upload' | 'library'>('upload');
  const [resumed, setResumed] = useState(false);
  /** 已上传的文件信息 */
  const [uploadedFile, setUploadedFile] =
    useState<DocumentChatUploadResponse | null>(null);
  const [reading, setReading] = useState<ReadingChoice>({ mode: 'auto', start: '', end: '' });
  const newAttachment = useRef(false);
  /** 文件上传中 */
  const [uploading, setUploading] = useState(false);
  /** 上传进度 */
  const [uploadProgress, setUploadProgress] = useState(0);
  /** 文档对话消息列表（本地管理，不走 chatStore） */
  const [docMessages, setDocMessages] = useState<DocChatMessage[]>([]);
  /** 文档对话流式输出中 */
  const [docStreaming, setDocStreaming] = useState(false);
  /** 文档对话流式内容 */
  const [docStreamingContent, setDocStreamingContent] = useState("");
  /** 文档对话 AbortController */
  const docAbortRef = useRef<AbortController | null>(null);

  /** 文档库选择弹窗是否打开 */
  const [libraryPickerOpen, setLibraryPickerOpen] = useState(false);
  /** 从文档库选择中（核对文档版本） */
  const [selectingFromLibrary, setSelectingFromLibrary] = useState(false);

  /** 当前是否在文档对话模式 */
  const inDocMode = !!uploadedFile;

  /** 当前用户是否为游客（游客不能使用文档对话） */
  const isGuest = user?.user_type === "guest";
  const navigate = useNavigate();
  const { items: scopes, refresh: refreshScopes, ready: scopesReady, failed: scopesFailed } = useMemberOrganizations(isGuest ? undefined : user?.id);
  const libraryScope: DocumentScope = knowledgeScope === 'private' || knowledgeScope === 'public' || /^organization:[1-9]\d*$/.test(knowledgeScope)
    ? knowledgeScope as DocumentScope : 'accessible';
  function changeScope(scope: string) {
    if (isStreaming || loadingMessages || scope === knowledgeScope) return;
    switchConversation();
    startNewConversation(scope);
    if (conversationId !== undefined) navigate('/chat');
  }

  /** 滚动事件处理 */
  const handleScroll = useCallback(() => {
    if (!messagesContainerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } =
      messagesContainerRef.current;
    const distanceToBottom = scrollHeight - scrollTop - clientHeight;
    setIsAtBottom(distanceToBottom < 120);
    // 检测是否在顶部附近（scrollTop < 120 视为在顶部）
    setIsAtTop(scrollTop < 120);
  }, []);

  /** 滚动到顶部 */
  const scrollToTop = useCallback(() => {
    messagesContainerRef.current?.scrollTo({
      top: 0,
      behavior: "smooth",
    });
  }, []);

  /** 滚动到底部 */
  const scrollToBottom = useCallback(() => {
    messagesContainerRef.current?.scrollTo({
      top: messagesContainerRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, []);

  // 页面加载时获取对话列表
  useEffect(() => {
    loadConversations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // URL conversationId 变化时，同步选中对话
  useEffect(() => {
    if (conversationId !== undefined) {
      const id = Number(conversationId);
      if (!Number.isNaN(id) && id !== currentConversationId) {
        selectConversation(id);
        return;
      }
    } else if (currentConversationId !== null && conversationId === undefined) {
      startNewConversation();
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId]);

  // Also called by the sidebar when "新对话" doesn't change the URL.
  const documentSelection = useRef(0);
  const resetReader = useCallback(() => {
    documentSelection.current++;
    docAbortRef.current?.abort();
    docAbortRef.current = null;
    setInputVersion(version => version + 1);
    setUploading(false);
    setSelectingFromLibrary(false);
    setLibraryPickerOpen(false);
    setDocMessages([]);
    setDocConversationId(null);
    setUploadedFile(null);
    setDocStreaming(false);
    setDocStreamingContent("");
    setResumed(false);
  }, []);
  const previousView = useRef({ conversationId, userId: user?.id });
  function switchConversation(nextId?: number) {
    // Clear exactly once, before navigation. A second remount from the URL
    // effect would discard typing or a file chosen immediately afterwards.
    previousView.current = { conversationId: nextId?.toString(), userId: user?.id };
    resetReader();
  }
  useEffect(() => {
    const before = previousView.current;
    if (before.conversationId !== conversationId || before.userId !== user?.id) {
      previousView.current = { conversationId, userId: user?.id };
      resetReader();
    }
  }, [conversationId, user?.id, resetReader]);

  // 切换对话时强制滚动到底部
  useEffect(() => {
    setIsAtBottom(true);
  }, [conversationId]);

  // 自动滚动到底部
  useEffect(() => {
    if (isAtBottom && messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: "smooth" });
    }
  }, [
    messages,
    streamingContent,
    streaming,
    isAtBottom,
    docMessages,
    docStreamingContent,
    docStreaming,
  ]);

  // 错误自动清除
  useEffect(() => {
    if (error) {
      const timer = setTimeout(() => clearError(), 5000);
      return () => clearTimeout(timer);
    }
  }, [error, clearError]);

  // 组件卸载时取消文档对话流式请求
  useEffect(() => {
    const invalidateSelection = () => { documentSelection.current++; };
    return () => {
      invalidateSelection();
      docAbortRef.current?.abort(); docAbortRef.current = null;
    };
  }, []);

  /** 当前对话标题 */
  const currentTitle = inDocMode
    ? `📄 ${uploadedFile?.file_name || "文档对话"}`
    : conversations.find((c) => c.id === currentConversationId)?.title || savedTitle ||
      "新对话";

  async function openDocument(file: File | number | 'resume') {
    if (isGuest || uploading || selectingFromLibrary || loadingMessages || streaming || docStreaming) return;
    const resume = file === 'resume';
    if (resume && (!currentConversationId || !documentReader)) return;
    const version = ++documentSelection.current;
    const kind = resume ? documentReader! : typeof file === "number" ? "library" : "upload";
    setUploading(file instanceof File);
    setSelectingFromLibrary(!(file instanceof File));
    setUploadProgress(0);
    try {
      let response: DocumentChatUploadResponse;
      if (file === 'resume') response = await documentChatApi.resumeDocument(currentConversationId!);
      else if (typeof file === 'number') response = await documentChatApi.selectDocumentFromLibrary(file);
      else response = await documentChatApi.uploadDocument(file, percent => {
        if (version === documentSelection.current) setUploadProgress(percent);
      });
      if (version !== documentSelection.current) return;
      const current = useChatStore.getState();
      if (current.knowledgeScope !== 'all') current.startNewConversation();
      setDocConversationId(useChatStore.getState().currentConversationId);
      setUploadedFile(response);
      setReaderKind(kind);
      setReading(defaultReading(response));
      setResumed(resume);
      newAttachment.current = !resume;
      setDocMessages([]);
      const note = response.truncated ? "（内容过长已截断）" : response.context_mode === 'excerpts' ? "（支持全文选段）" : "";
      toastSuccess(resume ? "已继续阅读" : "文档已加载",
        response.file_name + " · " + response.char_count.toLocaleString() + " 字符" + note);
    } catch (err) {
      if (version === documentSelection.current) apiError(resume ? "无法继续阅读" : "文档加载失败", err);
    } finally {
      if (version === documentSelection.current) {
        setUploading(false);
        setSelectingFromLibrary(false);
        setUploadProgress(0);
      }
    }
  }

  function handleClearFile() {
    if (docAbortRef.current) return;
    detachDocument();
  }

  function detachDocument() {
    documentSelection.current++;
    // Keep questions and answers in their original order. Excerpts are for this view only.
    if (docMessages.length) {
      const chat = useChatStore.getState();
      const previous = docConversationId === chat.currentConversationId ? chat.messages : [];
      useChatStore.setState({
        currentConversationId: docConversationId,
        currentTitle: docConversationId === chat.currentConversationId ? chat.currentTitle : currentTitle,
        documentReader: docConversationId ? readerKind : null,
        messages: [...previous, ...docMessages.map(({ id, role, content, created_at, is_degraded, degrade_reason }) =>
          ({ id, role, content, created_at, is_degraded, degrade_reason, is_document_chat: true }))],
      });
      if (docConversationId && String(docConversationId) !== conversationId) {
        previousView.current = { conversationId: String(docConversationId), userId: user?.id };
        navigate('/chat/' + docConversationId, { replace: true });
      }
    }
    setDocMessages([]);
    setDocConversationId(null);
    setUploadedFile(null);
    setResumed(false);
  }

  async function handleDocSend(question: string): Promise<boolean> {
    const selection = readingRequest(uploadedFile, reading);
    if (!uploadedFile || !selection || docAbortRef.current) return false;
    const userMsg: DocChatMessage = {
      id: temporaryId(), role: "user", content: question, created_at: new Date().toISOString(),
    };
    setDocMessages(prev => [...prev, userMsg]);
    setDocStreaming(true);
    setDocStreamingContent("");
    const controller = new AbortController();
    docAbortRef.current = controller;
    const current = () => docAbortRef.current === controller && !controller.signal.aborted;
    let excerpts: DocumentExcerpt[] = [];
    let partial = "";
    let answered = false;
    let answerId: number | undefined;
    const append = (content: string, reason?: string) => {
      const message: DocChatMessage = {
        id: answerId ?? temporaryId(), role: "assistant", content,
        excerpts, created_at: new Date().toISOString(), is_degraded: !!reason, degrade_reason: reason,
      };
      setDocMessages(prev => [...prev, message]);
      setDocStreamingContent("");
      partial = "";
    };
    try {
      await documentChatApi.askDocumentStream({
        session_id: uploadedFile.session_id, ...selection, question,
        ...(docConversationId && uploadedFile.context_mode && newAttachment.current && { new_attachment: true }),
        conversation_id: docConversationId ?? undefined,
      }, {
        onReceipt: receipt => {
          if (!current()) return;
          newAttachment.current = false;
          setDocConversationId(receipt.conversation_id);
          answerId = receipt.message_id;
          const saved = receipt.question_id;
          if (saved) setDocMessages(prev => prev.map(m => m.id === userMsg.id ? { ...m, id: saved } : m));
        },
        onSources: items => {
          if (current()) excerpts = readExcerpts(items, uploadedFile);
        },
        onChunk: text => {
          if (!current()) return;
          partial += text;
          setDocStreamingContent(partial);
        },
        onDone: data => {
          if (!current()) return;
          answered = true;
          append(data.content);
          newAttachment.current = false;
          if (data.conversation_id) setDocConversationId(data.conversation_id);
          void loadConversations();
        },
        onError: msg => {
          if (!current()) return;
          append(partial, msg);
          toastError("文档对话失败", msg);
          void loadConversations();
        },
      }, controller.signal);
      return answered || docAbortRef.current !== controller;
    } catch (err) {
      if (docAbortRef.current !== controller) return true;
      if (controller.signal.aborted || err instanceof DOMException && err.name === "AbortError") {
        if (partial.trim()) append(partial, "已停止生成");
      } else {
        if (err instanceof HttpClientError && [403, 404, 409].includes(err.status)) {
          // This closure holds the messages before the failed send. Preserve
          // earlier replies without their excerpts and return only the draft.
          detachDocument();
        } else if (partial.trim()) append(partial, "回答中断，已保留收到的内容");
        else setDocMessages(prev => prev.filter(item => item.id !== userMsg.id));
        apiError("文档对话失败", err);
      }
      return false;
    } finally {
      if (docAbortRef.current === controller) {
        setDocStreaming(false);
        setDocStreamingContent("");
        docAbortRef.current = null;
      }
    }
  }

  /** 文档对话停止生成 */
  const handleDocStop = useCallback(() => {
    docAbortRef.current?.abort();
  }, []);

  /** 统一发送处理 */
  function handleSend(message: string) {
    setIsAtBottom(true);
    if (inDocMode) {
      return handleDocSend(message);
    } else {
      return sendMessage(message);
    }
  }

  /** 统一停止处理 */
  function handleStop() {
    if (inDocMode) {
      handleDocStop();
    } else {
      stopStreaming();
    }
  }

  /** 文档对话流式输出中的临时 AI 消息
   *
   * 修复问题2：此前条件为 `docStreaming && docStreamingContent`，
   * 导致流式开始但首个文本块到达前（content 为空）不显示消息气泡，
   * 用户看不到大模型头像和思考状态指示。
   * 修复后：只要 docStreaming 为 true 即创建消息气泡，
   * MessageBubble 组件通过 `streaming && !content` 判断显示 TypingIndicator。
   */
  const docStreamingMessage: ChatMessage | null = docStreaming
    ? {
        id: -1,
        role: "assistant",
        content: docStreamingContent,
        created_at: new Date().toISOString(),
      }
    : null;

  /** 知识库问答流式输出中的临时 AI 消息 */
  const kbStreamingMessage: ChatMessage | null =
    !inDocMode && streaming
      ? {
          id: -1,
          role: "assistant",
          content: streamingContent,
          sources: streamingSources,
          created_at: new Date().toISOString(),
        }
      : null;

  const isStreaming = inDocMode ? docStreaming : streaming;
  const showEmptyState = inDocMode
    ? !docMessages.length && !docStreaming && !(resumed && messages.length)
    : !messages.length && !streaming && !loadingMessages;
  let lastIndex = messages.length - 1;
  while (lastIndex >= 0 && messages[lastIndex].unsaved) lastIndex--;
  const lastReply = messages[lastIndex];
  const canResume = !inDocMode && !isGuest && currentConversationId && documentReader;

  return (
    <div className="flex h-screen overflow-hidden bg-canvas">
      {/* 侧边栏 - 桌面端固定，移动端抽屉 */}
      <div
        className={cn(
          "fixed inset-0 z-50 lg:static lg:z-auto",
          sidebarOpen ? "block" : "hidden lg:block",
        )}
      >
        {sidebarOpen && (
          <div
            // 修复：bg-black/50 在高缩放比例下仍与背景过度融合，提升至 bg-black/70
            className="absolute inset-0 bg-black/70 lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}
        {/* 修复：wrapper 添加 bg-surface 确保侧边栏区域完全不透明 */}
        {/* 移动端优化：添加 mobile-solid-bg，在 <768px 时强制纯白/纯黑背景 */}
        <div className="relative h-full w-60 bg-surface mobile-solid-bg">
          <ChatSidebar onCollapse={() => setSidebarOpen(false)} onChangeConversation={switchConversation}
            activeDocumentConversation={inDocMode ? docConversationId : undefined} />
        </div>
      </div>

      {/* 主内容区 */}
      <main className="flex flex-1 flex-col overflow-hidden">
        {/* 顶部工具栏 */}
        <header className="border-b border-line bg-surface px-4 py-3 lg:px-6">
          <div className="flex items-center gap-3">
            {/* 移动端菜单按钮 */}
            <button
              onClick={() => setSidebarOpen(true)}
              className="rounded p-1.5 text-ink-secondary hover:bg-muted lg:hidden"
              aria-label="打开侧边栏"
            >
              <Menu className="h-5 w-5" />
            </button>

            {/* 文档对话模式标识 */}
            {inDocMode && (
              <FileText className="h-4 w-4 shrink-0 text-brand" />
            )}

            {/* 页面标题 */}
            <h1 className="truncate text-base font-semibold text-ink">
              {currentTitle}
            </h1>

            {!!canResume && (
              <button type="button" className="ml-auto shrink-0 rounded-md border border-line px-2.5 py-1.5 text-xs text-brand hover:bg-muted disabled:opacity-50"
                onClick={() => openDocument('resume')} disabled={loadingMessages || uploading || selectingFromLibrary || streaming}
                title={documentReader === 'upload' ? '临时文件自上传起保留 1 小时' : '重新检查文档版本与当前访问权限'}>
                继续阅读{documentReader === 'upload' ? '临时文件' : '库内文档'}
              </button>
            )}

            {/* 文档对话模式标签 */}
            {inDocMode && (
              <span className="shrink-0 rounded-full bg-brand/10 px-2 py-0.5 text-xs text-brand">
                文档对话
              </span>
            )}
          </div>
        </header>

        {/* 错误提示条 */}
        {error && !inDocMode && (
          <div className="border-b border-danger/30 bg-danger/10 px-4 py-2 text-sm text-danger dark:bg-danger/20">
            {error}
          </div>
        )}

        {/* 消息列表区容器（相对定位，用于放置浮动滚动按钮） */}
        <div className="relative flex-1 overflow-hidden">
        {/* 消息列表区（滚动容器） */}
        <div
          ref={messagesContainerRef}
          onScroll={handleScroll}
          className="h-full overflow-y-auto px-4 py-6"
        >
          {inDocMode ? (
            // 文档对话模式
            showEmptyState ? (
              <div className="flex h-full items-center justify-center">
                <EmptyState
                  icon={<FileText className="h-6 w-6" />}
                  title="文档已就绪"
                  description={uploadedFile?.context_mode === 'excerpts'
                    ? '已加载 ' + uploadedFile.char_count.toLocaleString() + ' 字符。默认按问题选段，可切换到通篇摘读或指定范围。'
                    : '已加载 ' + uploadedFile?.char_count.toLocaleString() + ' 字符，在下方输入框提问（翻译、总结、解释等）'}
                  className="py-0"
                />
              </div>
            ) : (
              <div className="mx-auto max-w-3xl space-y-4">
                {resumed && messages.length > 0 && <>
                  {messages.map(message => <MessageBubble key={message.id} message={message} />)}
                  <p className="border-t border-line pt-3 text-center text-xs text-ink-secondary">已继续阅读 · 只使用这份文档的完整问答作为追问上下文</p>
                </>}
                {docMessages.map((message) => (
                  <div key={message.id}>
                    <MessageBubble message={message} />
                    {!!message.excerpts?.length && <DocumentEvidence parts={message.excerpts} disabled={docStreaming} change={setReading} />}
                  </div>
                ))}
                {docStreamingMessage && (
                  <MessageBubble message={docStreamingMessage} streaming={true} />
                )}
                <div ref={messagesEndRef} />
              </div>
            )
          ) : // 知识库问答模式
          loadingMessages ? (
            <div className="flex h-full items-center justify-center">
              <Spinner className="h-6 w-6 text-brand" />
            </div>
          ) : showEmptyState ? (
            <div className="flex h-full items-center justify-center">
              <EmptyState
                icon={<MessageSquare className="h-6 w-6" />}
                title="开始新对话"
                description="在下方输入框中提问，AI 将基于您的知识库回答。点击📎上传文档或📚从文档库选择文档进行对话"
                className="py-0"
              />
            </div>
          ) : (
            <div className="mx-auto max-w-3xl space-y-4">
              {messages.map((message) => (
                <MessageBubble key={message.id} message={message}
                  showRegenerate={!!currentConversationId && !streaming && message === lastReply &&
                    message.role === "assistant" && !message.is_document_chat}
                  regenerating={streaming}
                  onRegenerate={() => regenerateMessage(message.id)}
                />
              ))}
              {kbStreamingMessage && (
                <MessageBubble message={kbStreamingMessage} streaming={true} />
              )}
              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* 移动到最顶部按钮（顶部时隐藏，位于右侧） */}
        {!isAtTop && (
          <button
            onClick={scrollToTop}
            className={cn(
              "absolute right-4 top-3 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-line bg-surface text-ink-secondary shadow-md transition-colors hover:bg-muted hover:text-ink",
            )}
            aria-label="移动到最顶部"
            title="移动到最顶部"
          >
            <ChevronUp className="h-4 w-4" />
          </button>
        )}

        {/* 移动到最底部按钮（底部时隐藏，位于右侧） */}
        {!isAtBottom && (
          <button
            onClick={scrollToBottom}
            className={cn(
              "absolute bottom-3 right-4 z-10 flex h-9 w-9 items-center justify-center rounded-full border border-line bg-surface text-ink-secondary shadow-md transition-colors hover:bg-muted hover:text-ink",
            )}
            aria-label="移动到最底部"
            title="移动到最底部"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        )}
        </div>

        {!inDocMode && !isGuest && <label className="flex flex-wrap items-center gap-2 px-4 pt-2 text-xs text-ink-secondary">问答范围
          <select aria-label="问答范围" className="max-w-full rounded border border-line bg-surface px-2 py-1 text-ink" value={knowledgeScope}
            disabled={isStreaming || loadingMessages || uploading || selectingFromLibrary} onChange={event => changeScope(event.target.value)}>
            <option value="all">全部可见资料</option><option value="private">仅我的个人文档</option><option value="public">仅公共文档</option>
            {scopes.map(org => <option key={org.id} value={'organization:' + org.id}>组织 · {org.name}</option>)}
            {knowledgeScope.startsWith('organization:') && !scopes.some(o => 'organization:' + o.id === knowledgeScope) && <option value={knowledgeScope}>原组织 · 待核实访问权限</option>}
          </select>{currentConversationId && <span>切换范围将新建对话</span>}
        </label>}
        {/* 输入区 */}
        <ChatInput
          key={inputVersion}
          streaming={isStreaming}
          busy={loadingMessages}
          onSend={handleSend}
          onStop={handleStop}
          onFileSelect={isGuest ? undefined : openDocument}
          onOpenLibrary={isGuest ? undefined : () => { refreshScopes(); setLibraryPickerOpen(true); }}
          uploadedFile={uploadedFile}
          reading={reading}
          onReadingChange={setReading}
          onClearFile={inDocMode ? handleClearFile : undefined}
          uploading={uploading || selectingFromLibrary}
          uploadProgress={uploadProgress}
        />
      </main>

      {/* 文档库选择弹窗 */}
      <DocumentLibraryPicker
        key={user?.id}
        open={libraryPickerOpen}
        initialScope={libraryScope}
        organizations={scopes}
        refresh={refreshScopes}
        membershipPending={!scopesReady}
        membershipError={scopesFailed}
        onClose={() => setLibraryPickerOpen(false)}
        onSelect={openDocument}
      />
    </div>
  );
}
