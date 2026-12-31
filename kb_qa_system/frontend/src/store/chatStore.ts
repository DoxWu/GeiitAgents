/**
 * 聊天状态管理 Store
 *
 * 作用：
 *   使用 Zustand 管理聊天页面的状态，包括：
 *   - 对话列表与当前选中对话
 *   - 当前对话的消息历史
 *   - 流式输出状态（累积文本、引用来源、是否输出中）
 *   - 流式请求取消（AbortController）
 *   - 加载状态与错误处理
 *
 * 使用方式：
 *   import { useChatStore } from '@/store/chatStore';
 *   const { messages, sendMessage, streaming } = useChatStore();
 */

import { create } from "zustand";
import * as chatApi from "@/api/chat";
import type {
  Conversation,
  ChatMessage,
  SourceItem,
} from "@/types/chat";

/**
 * 模块级流式请求控制器
 *
 * 作用：
 *   存储 currentStreaming 请求的 AbortController，支持取消流式输出。
 *   使用模块级变量而非 Store 状态，避免非序列化对象进入状态树。
 */
let streamingController: AbortController | null = null;
let listVersion = 0;
let detailVersion = 0;
let sessionVersion = 0;
let nextTemporaryId = -1;
export function temporaryId() { return --nextTemporaryId; }

/** 聊天 Store 状态接口 */
interface ChatState {
  // ===== 对话列表状态 =====
  /** 对话列表 */
  conversations: Conversation[];
  /** 对话列表加载中 */
  loadingConversations: boolean;
  conversationPage: number;
  conversationCursor?: number;
  conversationSearch: string;
  hasMoreConversations: boolean;
  currentTitle: string;

  // ===== 当前对话状态 =====
  /** 当前对话ID（null 表示新对话） */
  currentConversationId: number | null;
  knowledgeScope: string;
  documentReader: Conversation["document_reader"];
  /** 当前对话的消息列表 */
  messages: ChatMessage[];
  /** 消息加载中 */
  loadingMessages: boolean;

  // ===== 流式输出状态 =====
  /** 是否正在流式输出 */
  streaming: boolean;
  /** 流式输出中累积的文本 */
  streamingContent: string;
  /** 流式输出中收到的引用来源 */
  streamingSources: SourceItem[];

  // ===== 错误状态 =====
  /** 错误信息 */
  error: string | null;

  // ===== 对话操作 =====
  /** 加载对话列表 */
  loadConversations: (search?: string, more?: boolean) => Promise<void>;
  /** 选择对话，加载消息历史 */
  selectConversation: (id: number) => Promise<void>;
  /** 开始新对话（清空当前对话和消息） */
  startNewConversation: (scope?: string) => void;

  // ===== 消息操作 =====
  /**
   * 发送消息（流式）
   *
   * 作用：
   *   1. 立即追加用户消息到 messages
   *   2. 启动流式请求，逐块累积回答
   *   3. 完成后追加完整 assistant 消息
   *   4. 新对话时刷新对话列表获取 conversation_id
   *
   * @param question - 用户问题
   */
  sendMessage: (question: string) => Promise<boolean>;
  /**
   * 重新生成最后一条 AI 回答（流式）
   *
   * 作用：
   *   1. 移除 messages 中最后一条 assistant 消息
   *   2. 调用 /chat/regenerate/stream 重新生成
   *   3. 流式累积新回答，完成后追加 assistant 消息（is_regenerated=true）
   *
   * @param messageId - 可选，要重新生成的 AI 消息 ID（默认最后一条）
   */
  regenerateMessage: (messageId?: number) => Promise<void>;
  /** 停止流式输出 */
  stopStreaming: () => void;

  // ===== 对话管理 =====
  /** 删除对话 */
  removeConversation: (id: number) => Promise<void>;

  /** 清除错误 */
  clearError: () => void;
}

/** 生成幂等性键（符合后端 [a-zA-Z0-9_-] 正则，长度 1-100） */
function generateIdempotencyKey(): string {
  return `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 聊天 Store */
export const useChatStore = create<ChatState>((set, get) => ({
  // ===== 初始状态 =====
  conversations: [],
  loadingConversations: false,
  conversationPage: 0,
  conversationSearch: "",
  hasMoreConversations: false,
  currentTitle: "",

  currentConversationId: null,
  knowledgeScope: 'all',
  documentReader: null,
  messages: [],
  loadingMessages: false,

  streaming: false,
  streamingContent: "",
  streamingSources: [],

  error: null,

  // ===== 对话操作 =====
  loadConversations: async (search = get().conversationSearch, more = false) => {
    const state = get();
    const query = search.trim();
    if (more && (state.loadingConversations || !state.hasMoreConversations || state.conversationSearch !== query)) return;
    const version = ++listVersion;
    const page = more ? state.conversationPage + 1 : 1;
    const reset = query !== state.conversationSearch;
    set({ loadingConversations: true, conversationSearch: query,
      ...(reset && { conversations: [], hasMoreConversations: false, conversationCursor: undefined, conversationPage: 0 }) });
    try {
      const response = await chatApi.getConversations(page, 20, query, more ? state.conversationCursor : undefined);
      if (version !== listVersion) return;
      const results = new Map((more ? state.conversations : []).map(row => [row.id, row]));
      for (const row of response.items) results.set(row.id, row);
      set({
        conversations: [...results.values()],
        conversationPage: page,
        conversationCursor: response.next_cursor ?? undefined,
        hasMoreConversations: !!response.next_cursor || (response.items.length > 0 && page * 20 < response.total),
        currentTitle: results.get(get().currentConversationId ?? -1)?.title ?? get().currentTitle,
        loadingConversations: false,
      });
    } catch (err) {
      if (version !== listVersion) return;
      set({
        loadingConversations: false,
        error: err instanceof Error ? err.message : "加载对话列表失败",
      });
    }
  },

  selectConversation: async (id: number) => {
    const version = ++detailVersion;
    // 如果正在流式输出，先停止
    if (get().streaming) {
      get().stopStreaming();
      streamingController = null;
    }

    set({
      currentConversationId: id,
      currentTitle: get().conversations.find(c => c.id === id)?.title ?? "",
      documentReader: null,
      knowledgeScope: get().conversations.find(c => c.id === id)?.knowledge_scope ?? 'all',
      streaming: false, streamingContent: '', streamingSources: [],
      messages: [],
      loadingMessages: true,
      error: null,
    });

    try {
      const conversation = await chatApi.getConversationDetail(id);
      if (detailVersion !== version || get().currentConversationId !== id) return;
      set({
        knowledgeScope: conversation.knowledge_scope ?? 'all',
        currentTitle: conversation.title,
        documentReader: conversation.document_reader,
        messages: conversation.messages || [],
        loadingMessages: false,
      });
    } catch (err) {
      if (detailVersion !== version || get().currentConversationId !== id) return;
      set({
        loadingMessages: false,
        error: err instanceof Error ? err.message : "加载对话详情失败",
      });
    }
  },

  startNewConversation: (scope = 'all') => {
    detailVersion++;
    // 如果正在流式输出，先停止
    if (get().streaming) {
      get().stopStreaming();
      streamingController = null;
    }
    set({
      currentConversationId: null,
      knowledgeScope: scope,
      currentTitle: "",
      documentReader: null,
      streaming: false, loadingMessages: false,
      messages: [],
      streamingContent: "",
      streamingSources: [],
      error: null,
    });
  },

  // ===== 消息操作 =====
  sendMessage: async (question: string) => {
    const state = get();

    // 流式输出中不允许发送新消息
    if (state.streaming || state.loadingMessages) return false;

    // 空问题不发送
    const trimmedQuestion = question.trim();
    if (!trimmedQuestion) return false;

    // 1. 立即追加用户消息到 messages（前端临时 ID）
    const userMessage: ChatMessage = {
      id: temporaryId(),
      role: "user",
      content: trimmedQuestion,
      created_at: new Date().toISOString(),
    };

    set({
      messages: [...state.messages, userMessage],
      streaming: true,
      streamingContent: "",
      streamingSources: [],
      error: null,
    });

    // 2. 创建 AbortController
    const controller = new AbortController();
    streamingController = controller;
    const active = () => streamingController === controller;

    let receivedConversationId: number | undefined;
    let answered = false;
    let receivedMessageId: number | undefined;
    // 3. 构建请求
    const requestData = {
      question: trimmedQuestion,
      ...(state.knowledgeScope !== 'all' ? { knowledge_scope: state.knowledgeScope } : {}),
      conversation_id: state.currentConversationId ?? undefined,
      stream: true,
      idempotency_key: generateIdempotencyKey(),
    };

    try {
      await chatApi.askStream(
        requestData,
        {
          onReceipt: receipt => {
            if (!active() || controller.signal.aborted) return;
            receivedConversationId = receipt.conversation_id;
            receivedMessageId = receipt.message_id;
            const id = receipt.question_id;
            if (id) set(s => ({ messages: s.messages.map(m => m === userMessage ? { ...m, id } : m) }));
          },
          onSources: (sources) => {
            if (!active() || controller.signal.aborted) return;
            set({ streamingSources: sources as SourceItem[] });
          },
          onChunk: (text) => {
            if (!active() || controller.signal.aborted) return;
            set((s) => ({ streamingContent: s.streamingContent + text }));
          },
          onDone: (data) => {
            if (!active() || controller.signal.aborted) return;
            receivedConversationId = data.conversation_id ?? receivedConversationId;
            answered = true;
            // 追加完整的 assistant 消息到 messages
            const assistantMessage: ChatMessage = {
              id: data.message_id ?? temporaryId(),
              role: "assistant",
              content: data.content,
              sources: get().streamingSources,
              created_at: new Date().toISOString(),
              is_degraded: data.degraded,
              degrade_reason: data.degrade_reason,
            };
            set((s) => ({
              messages: [...s.messages, assistantMessage],
              streamingContent: "",
              streamingSources: [],
            }));
          },
          onError: (message) => {
            if (!active() || controller.signal.aborted) return;
            // 修复：LLM 流式错误时，追加一条 fallback 智能体消息气泡
            // 作用：此前只设置 error 状态（顶部提示条），不产生消息气泡，
            //       导致用户只能看见自己的提问，看不见智能体任何反馈。
            //       修复后：以"降级回复"形式追加 assistant 消息，明确告知失败原因。
            const errorMessage: ChatMessage = {
              id: receivedMessageId ?? temporaryId(),
              unsaved: !receivedMessageId,
              role: "assistant",
              content: get().streamingContent,
              sources: get().streamingSources,
              created_at: new Date().toISOString(),
              is_degraded: true,
              degrade_reason: get().streamingContent ? `回答未完成：${message}` : `智能体响应失败：${message}`,
            };
            set((s) => ({
              messages: [...s.messages, errorMessage],
              error: message,
              streamingContent: "",
              streamingSources: [],
            }));
          },
        },
        controller.signal,
      );

      if (!active()) return true;
      if (!state.currentConversationId && receivedConversationId) set({
        currentConversationId: receivedConversationId, currentTitle: Array.from(trimmedQuestion).slice(0, 20).join(""),
      });
      await get().loadConversations();
      // Compatibility for old servers: never attach a different existing conversation by list order.
      if (active() && answered && !state.currentConversationId && !receivedConversationId) {
        const created = get().conversations.filter(c => !state.conversations.some(old => old.id === c.id)
          && (c.knowledge_scope ?? 'all') === state.knowledgeScope);
        if (created.length === 1) set({ currentConversationId: created[0].id });
      }
      return answered || !active();
    } catch (err) {
      if (!active()) return true;
      // 处理取消操作（AbortError）
      // 注意：DOMException 在部分环境中不是 Error 实例，需通过 name 判断
      if (err && typeof err === "object" && err.name === "AbortError") {
        // 用户主动取消，不设置错误状态
        // 如果已有部分内容，保存为降级回复
        const partialContent = get().streamingContent;
        if (partialContent.trim()) {
          const partialMessage: ChatMessage = {
            id: temporaryId(), unsaved: true,
            role: "assistant",
            content: partialContent,
            sources: get().streamingSources,
            created_at: new Date().toISOString(),
            is_degraded: true,
            degrade_reason: "用户取消输出",
          };
          set((s) => ({
            messages: [...s.messages, partialMessage],
          }));
        }
      } else {
        // 修复：非取消错误时，追加 fallback 智能体消息气泡
        // 作用：此前只设置 error 状态，不产生消息气泡，用户看不见智能体反馈。
        //       修复后：以"降级回复"形式追加 assistant 消息，告知失败原因。
        const errMsg = err instanceof Error ? err.message : "发送消息失败，请重试";
        // 若已累积部分流式内容，保存为降级回复（保留已生成内容）
        const partialContent = get().streamingContent;
        const errorMessage: ChatMessage = {
          id: temporaryId(), unsaved: true,
          role: "assistant",
          content: partialContent,
          sources: get().streamingSources,
          created_at: new Date().toISOString(),
          is_degraded: true,
          degrade_reason: partialContent.trim()
            ? `响应中断：${errMsg}（已保留部分内容）`
            : `响应失败：${errMsg}`,
        };
        set((s) => ({
          messages: [...s.messages, errorMessage],
          error: errMsg,
          streamingContent: "",
          streamingSources: [],
        }));
      }
      return answered;
    } finally {
      if (active()) {
        streamingController = null;
        set({ streaming: false, streamingContent: "", streamingSources: [] });
      }
    }
  },

  /**
   * 重新生成最后一条 AI 回答（流式）
   *
   * 实现步骤：
   *   1. 校验：必须存在 currentConversationId 和 assistant 消息
   *   2. 保留原回答，移除上次未保存的临时片段
   *   3. 启动流式重新生成请求
   *   4. 流式累积内容到 streamingContent
   *   5. 收到成功回执后替换原回答（is_regenerated=true）
   *   6. 失败或停止时保留原回答和本次已接收的临时片段
   */
  regenerateMessage: async (messageId?: number) => {
    const state = get();
    if (state.streaming || state.loadingMessages) return;

    const conversationId = state.currentConversationId;
    if (!conversationId) {
      set({ error: "当前无对话，无法重新生成" });
      return;
    }

    const messages = state.messages;
    let targetIndex = messages.length - 1;
    while (targetIndex >= 0 && messages[targetIndex].unsaved) targetIndex--;
    const targetMessage = messages[targetIndex];
    if (!targetMessage || targetMessage.role !== 'assistant' || targetMessage.is_document_chat ||
        (messageId !== undefined && messageId !== targetMessage.id)) {
      set({ error: "请重新打开对话，确认要重新生成的最近回答。" });
      return;
    }
    const remainingMessages = messages.slice(0, targetIndex);

    // 重置流式状态
    const controller = new AbortController();
    streamingController = controller;
    const active = () => streamingController === controller;
    set({
      messages: remainingMessages,
      streaming: true,
      streamingContent: "",
      streamingSources: [],
      error: null,
    });

    const restore = (reason: string, cancelled = false) => {
      const partial = get().streamingContent;
      const restored: ChatMessage[] = partial.trim() ? [...messages, {
        id: temporaryId(), unsaved: true,
        role: "assistant",
        sources: get().streamingSources,
        content: partial,
        created_at: new Date().toISOString(),
        is_degraded: true,
        degrade_reason: reason,
        is_regenerated: true,
      }] : messages;
      set({ messages: restored, streamingContent: "", streamingSources: [], error: cancelled ? null : reason });
    };
    try {
      let savedId = targetMessage.id;
      if (savedId < 1) {
        // A legacy stream did not include database IDs. Never submit a local ID, or
        // replace an unrelated answer if another device has appended a turn.
        const detail = await chatApi.getConversationDetail(conversationId);
        if (!active()) return;
        if (controller.signal.aborted) throw new DOMException("已停止", "AbortError");
        const reply = detail.messages?.at(-1);
        const prompt = detail.messages?.at(-2);
        if (!reply || reply.role !== "assistant" || reply.is_document_chat || reply.content !== targetMessage.content ||
            reply.id < 1 || !prompt || prompt.role !== "user" || prompt.content !== remainingMessages.at(-1)?.content) {
          throw new Error("对话记录已变化，请重新打开对话再试。");
        }
        savedId = reply.id;
      }
      await chatApi.regenerateStream(
        {
          conversation_id: conversationId,
          message_id: savedId,
          idempotency_key: generateIdempotencyKey(),
        },
        {
          onSources: (sources) => {
            if (!active() || controller.signal.aborted) return;
            set({ streamingSources: sources as SourceItem[] });
          },
          onChunk: (text) => {
            if (!active() || controller.signal.aborted) return;
            set((s) => ({
              streamingContent: s.streamingContent + text,
            }));
          },
          onDone: (data) => {
            if (!active() || controller.signal.aborted) return;
            const newMessage: ChatMessage = {
              id: data.message_id ?? temporaryId(),
              role: "assistant",
              content: data.content,
              sources: get().streamingSources,
              created_at: new Date().toISOString(),
              is_degraded: data.degraded,
              degrade_reason: data.degrade_reason,
              is_regenerated: true,
            };
            set((s) => ({
              messages: [...s.messages, newMessage],
              streamingContent: "",
              streamingSources: [],
            }));
          },
          onError: (msg) => {
            if (active() && !controller.signal.aborted) restore("重新生成未完成：" + msg);
          },
        },
        controller.signal,
      );

      if (active()) await get().loadConversations();
    } catch (err) {
      if (!active()) return;
      if (controller.signal.aborted || (err instanceof DOMException && err.name === "AbortError")) {
        restore("已停止重新生成", true);
      } else {
        restore(err instanceof Error ? err.message : "重新生成失败，请稍后重试");
      }
    } finally {
      if (active()) {
        streamingController = null;
        set({ streaming: false, streamingContent: "", streamingSources: [] });
      }
    }
  },

  stopStreaming: () => {
    if (streamingController) {
      streamingController.abort();
    }
  },

  // ===== 对话管理 =====
  removeConversation: async (id: number) => {
    const version = sessionVersion;
    try {
      await chatApi.deleteConversation(id);
      if (version !== sessionVersion) return;
      if (get().currentConversationId === id) get().startNewConversation();
      set((state) => ({
        conversations: state.conversations.filter((c) => c.id !== id),
        // 如果删除的是当前对话，清空消息
        currentConversationId:
          state.currentConversationId === id ? null : state.currentConversationId,
        messages: state.currentConversationId === id ? [] : state.messages,
      }));
    } catch (err) {
      if (version !== sessionVersion) return;
      set({ error: err instanceof Error ? err.message : "删除对话失败" });
      throw err;
    }
  },

  clearError: () => set({ error: null }),
}));

export function resetCloudChat() {
  sessionVersion++; listVersion++; detailVersion++;
  streamingController?.abort(); streamingController = null;
  useChatStore.setState(useChatStore.getInitialState(), true);
}
