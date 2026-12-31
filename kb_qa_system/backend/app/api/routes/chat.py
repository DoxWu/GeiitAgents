"""
对话路由模块

作用：
    定义知识库问答相关的 API 接口，包括：
    - 提问（非流式）
    - 提问（流式 SSE）
    - 获取对话列表
    - 获取对话详情
    - 删除对话

实现方式：
    1. 使用 RAG 服务进行检索增强生成
    2. 流式接口使用 StreamingResponse + SSE
    3. 对话历史持久化到数据库
"""

import json
import logging
import time
from dataclasses import dataclass

from anyio import CancelScope
from starlette.background import BackgroundTasks
from starlette.concurrency import run_in_threadpool
from fastapi import APIRouter, Depends, HTTPException, status, Query, Path
from fastapi.responses import StreamingResponse
from sqlalchemy import update, func, or_
from sqlalchemy.orm import Session, aliased
from typing import Annotated, Any, Optional
from datetime import timedelta, timezone, tzinfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.core.database import get_db
from app.core.config import settings
from app.core.rate_limit import rate_limit
from app.services.request_concurrency import chat_request_limit
from app.core.redis import RedisManager, RedisKeys
from app.api.deps import get_current_active_user
from app.models.user import User
from app.models.document import Document
from app.services.permission import permission_service
from app.models.conversation import Conversation, Message
from app.schemas.chat import (
    QuestionRequest, AnswerResponse, ConversationResponse,
    ConversationListResponse, ConversationSummary,
    RegenerateRequest,
)

# 模块日志器
# 作用：记录流式处理异常等关键事件，便于排查问题
logger = logging.getLogger(__name__)

# 创建路由器
router = APIRouter(prefix="/chat", tags=["对话问答"])


def _check_guest_budget(user: User) -> None:
    if user.user_type != "guest":
        return
    used = RedisManager.get(f"guest:question_count:{user.id}")
    if int(used or 0) >= settings.GUEST_QUESTION_LIMIT:
        raise HTTPException(429, detail={"error": {
            "code": "GUEST_QUESTION_LIMIT_EXCEEDED",
            "message": f"临时用户提问次数已达上限（{settings.GUEST_QUESTION_LIMIT} 次），请注册正式账号继续使用",
        }})


@dataclass(frozen=True)
class _Turn:
    conversation_id: int
    question_id: int
    question: str
    user_id: int
    user_type: str
    started_at: float
    target_id: int | None = None


class _ChangedAnswer(Exception):
    """A newer reply already won the race, or this conversation was removed."""


def _commit_reply(turn: _Turn, done: dict, sources: list) -> int:
    """Persist a complete answer before acknowledging it. Never point to a deleted row."""
    from app.core.database import SessionLocal

    with SessionLocal() as db:
        conv_id = turn.conversation_id
        conversation = db.query(Conversation).filter(
            Conversation.id == conv_id, Conversation.user_id == turn.user_id, Conversation.is_active.is_(True),
        ).with_for_update().first()
        if conversation is None:
            raise _ChangedAnswer()
        answer = Message(
            conversation_id=conv_id, role="assistant", content=done["content"], sources=sources,
            is_degraded=bool(done.get("degraded")), degrade_reason=done.get("degrade_reason"),
            parent_message_id=turn.question_id, is_regenerated=turn.target_id is not None,
        )
        if turn.target_id is None:
            _increment_turn_count(db, conv_id)
        else:
            previous = db.query(Message).filter(
                Message.id == turn.target_id, Message.conversation_id == conv_id,
                Message.role == "assistant", Message.document_chat_scope.is_(None),
            ).with_for_update().first()
            if previous is None:
                raise _ChangedAnswer()
            # Keep the reply in the correct turn, and let the old feedback stay
            # with the old QA event. FK ON DELETE SET NULL detaches that event.
            answer.created_at = previous.created_at
            db.delete(previous)
            # Match the database clock used by created_at and onupdate. The
            # bundled PostgreSQL runs in Asia/Shanghai, other instances use UTC.
            conversation.updated_at = func.now()
        db.add(answer)
        db.flush()
        saved_id = answer.id
        db.commit()
        return saved_id


def _record_partial(turn: _Turn, text: str, sources: list) -> int | None:
    # A regenerated fragment is only a local draft. Keep the existing answer intact.
    if not text.strip() or turn.target_id is not None:
        return None
    from app.core.database import SessionLocal

    with SessionLocal() as db:
        conv_id = turn.conversation_id
        answer = Message(conversation_id=conv_id, parent_message_id=turn.question_id, role="assistant",
                         content=text, sources=sources, is_degraded=True, degrade_reason="stream_error")
        db.add(answer)
        db.flush()
        saved_id = answer.id
        _increment_turn_count(db, conv_id)
        db.commit()
        return saved_id


def _record_metrics(turn: _Turn, saved_id: int, done: dict, intent: str) -> None:
    from app.core.database import SessionLocal
    from app.core.prometheus_metrics import record_total_duration
    from app.services.qa_event_service import qa_event_service

    if turn.user_type == "guest":
        key = f"guest:question_count:{turn.user_id}"
        RedisManager.increment(key)
        RedisManager.expire(key, settings.GUEST_QUESTION_COUNT_TTL)
    elapsed = int((time.time() - turn.started_at) * 1000)
    with SessionLocal() as db:
        qa_event_service.record_event(
            db=db, message_id=saved_id, conversation_id=turn.conversation_id,
            user_id=turn.user_id, question=turn.question, answer=done["content"],
            metrics=done.get("metrics", {}), degraded=bool(done.get("degraded")),
            degrade_reason=done.get("degrade_reason"), total_time_ms=elapsed,
        )
    record_total_duration(intent, elapsed / 1000.0)


def _summarize_after_reply(conversation_id: int) -> None:
    if not settings.ENABLE_HISTORY_SUMMARY:
        return
    from app.core.database import SessionLocal
    from app.services.history_service import history_service

    try:
        with SessionLocal() as db:
            conversation = db.get(Conversation, conversation_id)
            if conversation is not None and conversation.is_active:
                history_service.maybe_generate_summary(db, conversation)
    except Exception:
        logger.warning("对话 %s 摘要未更新", conversation_id)


def _answer_stream(
    turn: _Turn, *, history: list, summary: str | None, switched: bool, document_ids: list[int] | None,
    rerank_mode: str, idempotency_lock_key: str | None, idempotency_lock_token: str | None,
) -> StreamingResponse:
    """A single terminal event after commit, shared by asking and regenerating."""
    background = BackgroundTasks()
    receipt = {"conversation_id": turn.conversation_id, "question_id": turn.question_id}

    def encode(event: dict) -> str:
        return f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

    async def event_stream():
        sources = []
        partial = []
        intent = "kb_query"
        done = None
        try:
            try:
                from app.services.rag_chain import get_rag_chain
                async for event in get_rag_chain().ask_stream(
                    question=turn.question, conversation_history=history, user_id=turn.user_id,
                    user_type=turn.user_type, summary=summary, intent_switched=switched,
                    document_ids=document_ids, rerank_mode=rerank_mode,
                ):
                    kind = event.get("type")
                    if kind == "done":
                        done = event
                        break
                    if kind == "error":
                        break
                    if kind == "sources":
                        sources = event["content"]
                        intent = (event.get("intent") or {}).get("type", intent)
                        yield encode({**event, **receipt})
                    elif kind == "chunk":
                        partial.append(event["content"])
                        yield encode(event)
            except Exception:
                logger.warning("对话 %s 模型流中断", turn.conversation_id)
            if not done or not isinstance(done.get("content"), str) or not done["content"].strip():
                saved_id = None
                try:
                    saved_id = await run_in_threadpool(_record_partial, turn, "".join(partial), sources)
                except Exception:
                    logger.warning("对话 %s 未能记录部分回答", turn.conversation_id)
                message = "重新生成中断，已保留原回答。" if turn.target_id else "未能完成回答，请重试。"
                yield encode({"type": "error", "content": message, **receipt, "message_id": saved_id})
                return
            if turn.target_id and done.get("degraded") and done.get("degrade_reason") != "no_citation":
                yield encode({"type": "error", "content": "模型暂时不可用，已保留原回答。", **receipt})
                return
            try:
                saved_id = await run_in_threadpool(_commit_reply, turn, done, sources)
            except _ChangedAnswer:
                yield encode({"type": "error", "content": "对话已更新或被删除，请重新打开核对。", **receipt})
                return
            except Exception:
                logger.warning("对话 %s 未能保存回答", turn.conversation_id)
                yield encode({"type": "error", "content": "未能保存回答，请先复制本次内容后再试。", **receipt})
                return
            try:
                await run_in_threadpool(_record_metrics, turn, saved_id, done, intent)
            except Exception:
                logger.warning("对话 %s 统计未更新", turn.conversation_id)
            if turn.target_id is None:
                background.add_task(_summarize_after_reply, turn.conversation_id)
            yield encode({**done, **receipt, "message_id": saved_id})
        finally:
            if idempotency_lock_key and idempotency_lock_token:
                with CancelScope(shield=True):
                    await run_in_threadpool(RedisManager.release_lock, idempotency_lock_key, idempotency_lock_token)

    return StreamingResponse(
        event_stream(), media_type="text/event-stream", background=background,
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
    )


def _scoped_documents(db: Session, user: User, scope: str) -> list[int] | None:
    """A scope only narrows RAG's own live permission check; empty never means unrestricted."""
    if scope == 'all':
        return None
    rows = db.query(Document.id).filter(Document.is_deleted.is_(False), Document.status == 'completed')
    org_id = scope.removeprefix('organization:')
    if scope == 'public':
        rows = rows.filter(Document.visibility == 'public')
    elif scope == 'private' and user.user_type != 'guest':
        rows = rows.filter(Document.visibility == 'private', Document.user_id == user.id)
    elif (scope.startswith('organization:') and user.user_type != 'guest' and org_id.isdigit()
          and int(org_id) in permission_service.get_active_organization_ids(db, user.id)):
        rows = rows.filter(Document.visibility == 'organization', Document.organization_id == int(org_id))
    else:
        raise HTTPException(403, detail={'error': {'code': 'SCOPE_DENIED', 'message': '问答范围已不可用，请切换范围并新建对话。'}})
    return [row[0] for row in rows]


# ============================================
# 提问（非流式）
# ============================================

@router.post(
    "/ask",
    response_model=AnswerResponse,
    summary="提问（非流式）",
    # 限流：每分钟最多 RATE_LIMIT_ASK_PER_MINUTE 次提问
    # 作用：防止单用户高频调用 LLM，控制成本和资源消耗
    dependencies=[
        Depends(rate_limit("ask", per_minute=settings.RATE_LIMIT_ASK_PER_MINUTE)),
        Depends(chat_request_limit(), scope="request"),
    ],
)
def ask_question(
    question_data: QuestionRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> Any:
    """
    提问接口（非流式）

    作用：
        接收用户问题，基于知识库检索并生成回答。
        一次性返回完整答案，同时记录全链路质量埋点。

    实现方式：
        1. 幂等性检查（可选，防止重复提交）
        2. 创建或获取对话
        3. 保存用户问题并提交事务（释放 DB 连接供 LLM 调用期间使用）
        4. 获取有效历史（含历史摘要，记忆衰退机制）
        5. 调用 RAG 服务检索+生成（含权限隔离）
        6. 保存 AI 回答到数据库 + 更新对话轮数
        7. 记录 QAEvent 质量埋点
        8. 尝试生成历史摘要（达到阈值时触发）
        9. 返回答案和引用来源（缓存幂等性结果）

    请求体：
        {
            "question": "如何使用异步编程？",
            "conversation_id": null,
            "idempotency_key": "req-abc-123"
        }

    响应（200）：
        {
            "answer": "异步编程是一种...",
            "sources": [...],
            "conversation_id": 1,
            "message_id": 2,
            "degraded": false,
            "degrade_reason": null
        }
    """
    import time as _time
    from app.services.qa_event_service import qa_event_service
    from app.services.history_service import history_service
    from app.services.intent_service import intent_service

    # 总耗时计时起点
    total_start = _time.time()

    # 0. 幂等性检查（P0-7：防止重复提交导致重复 LLM 调用）
    # 作用：前端因网络抖动/用户连点重复提交时，返回首次结果而非重复调用 LLM
    # 实现：Redis 锁 + 结果缓存，key 按 user_id 隔离
    scope = question_data.knowledge_scope
    document_ids = _scoped_documents(db, current_user, scope)
    idempotency_key = f'{scope}:{question_data.conversation_id or 0}:{question_data.idempotency_key}' if question_data.idempotency_key else None
    idempotency_lock_key = None
    idempotency_lock_token = None  # H-2: 锁唯一标识，释放时比对防误删
    idempotency_result_key = None
    if idempotency_key:
        idempotency_result_key = RedisKeys.idempotency_result(
            current_user.id, idempotency_key
        )
        # 0.1 检查是否有已完成的缓存结果
        cached = RedisManager.get(idempotency_result_key)
        if cached and isinstance(cached, dict):
            return cached
        # 0.2 抢占处理锁，防止并发重复处理
        # H-2 修复：使用 acquire_lock 获取唯一 token，release_lock 比对释放，防误删
        idempotency_lock_key = RedisKeys.idempotency_lock(
            current_user.id, idempotency_key
        )
        # L-1 修复：TTL 使用配置项 IDEMPOTENCY_LOCK_TTL，必须 > LLM_TIMEOUT
        idempotency_lock_token = RedisManager.acquire_lock(idempotency_lock_key, ttl=settings.IDEMPOTENCY_LOCK_TTL)
        if idempotency_lock_token is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"error": {"code": "DUPLICATE_REQUEST", "message": "请求正在处理中，请勿重复提交"}},
            )

    try:
        _check_guest_budget(current_user)
        # 1. 创建或获取对话
        conversation = _get_or_create_conversation(
            db=db,
            user_id=current_user.id,
            conversation_id=question_data.conversation_id,
            knowledge_scope=scope,
            title=question_data.question[:20]  # 用问题前20字作为标题
        )

        # 2. 保存用户问题
        user_message = Message(
            conversation_id=conversation.id,
            role="user",
            content=question_data.question,
        )
        db.add(user_message)
        # P0-4 修复：在调用 LLM 前提交用户消息，释放 DB 事务
        # 作用：原实现 db.flush() 仅发送 SQL 不提交事务，LLM 调用（数秒~数十秒）
        #       期间事务持续打开，导致：
        #       1. 连接池连接被占用，高并发时池耗尽
        #       2. PostgreSQL idle_in_transaction_session_timeout 超时被强制断开
        #       修复：改为 db.commit() 提交事务释放连接，LLM 调用期间 DB 空闲
        db.commit()
        db.refresh(user_message)  # 刷新获取自增 ID（commit 后对象 expire）
        db.refresh(conversation)  # 刷新 conversation（后续需要读取 turn_count 等）

        # 3. 获取有效对话历史（记忆衰退机制）
        # 作用：history_service 返回 (近期历史, 历史摘要)
        #   - 近期历史：最近 N 轮完整对话
        #   - 历史摘要：旧对话压缩后的摘要（可能为 None）
        # summary 会注入到 LLM 消息中作为长期上下文，避免旧对话信息丢失
        history, summary = history_service.get_effective_history(
            db, conversation, exclude_message_id=user_message.id
        )
        db.commit()

        # 3.5 意图切换检测
        # 作用：检测用户是否相对于最近一次提问切换了话题
        #   - 切换时：summary 置 None（不注入旧摘要污染检索），intent_switched=True 传给 RAG
        #   - 未切换：正常使用 summary，intent_switched=False
        # 检测策略：Embedding 余弦相似度为主，关键词 Jaccard 为辅，失败保守不切换
        # 日志：意图切换的详细信息在 intent_service.detect_intent_switch 内部已记录
        intent_result = intent_service.detect_intent_switch(
            question_data.question, history
        )
        effective_summary = None if intent_result.switched else summary

        # 4. 调用 RAG 服务
        # 懒加载 RAG 服务
        from app.services.rag_chain import get_rag_chain
        rag_chain = get_rag_chain()

        # 执行问答（传入 user_id 限定检索范围，防止越权访问他人文档）
        # 作用：RAG 内部根据 user_id 计算可访问文档（自己的 + 公共库），只在这些文档中检索
        # 传入 effective_summary 让 LLM 获取历史摘要，实现记忆衰退
        # 传入 intent_switched 让 RAG 调整 query 改写和 LLM 提示
        # P0-4：此时 DB 事务已关闭，LLM 调用期间不会占用 DB 连接
        result = rag_chain.ask(
            question=question_data.question,
            conversation_history=history,
            user_id=current_user.id,
            user_type=getattr(current_user, "user_type", "regular"),  # 任务5：透传用户类型，guest 仅检索公共库
            summary=effective_summary,
            intent_switched=intent_result.switched,
            document_ids=document_ids,
            rerank_mode=question_data.rerank_mode,
        )

        # 任务5：guest 用户提问计数 +1（仅在 LLM 调用成功后计数，失败不计数）
        if getattr(current_user, "user_type", "regular") == "guest":
            count_key = f"guest:question_count:{current_user.id}"
            RedisManager.increment(count_key)
            RedisManager.expire(count_key, settings.GUEST_QUESTION_COUNT_TTL)

        # 5. 保存 AI 回答（含降级标记，便于后续质量分析）+ 更新对话轮数
        # 作用：is_degraded/degrade_reason 记录本次回答是否走了兜底路径
        # turn_count +1 用于记忆衰退判断（达到阈值时触发摘要生成）
        assistant_message = Message(
            conversation_id=conversation.id,
            role="assistant",
            parent_message_id=user_message.id,
            content=result["answer"],
            sources=result["sources"],
            is_degraded=result.get("degraded", False),
            degrade_reason=result.get("degrade_reason"),
        )
        db.add(assistant_message)
        # C-3 修复：原子递增 turn_count，避免并发丢失更新
        # 作用：原实现 conversation.turn_count += 1 是 read-modify-write，并发丢失更新
        #       修复后用 SQL UPDATE 原子递增，行锁保证一致性
        _increment_turn_count(db, conversation.id)
        db.commit()
        db.refresh(assistant_message)
        db.refresh(conversation)  # 同步 turn_count 内存值，供 maybe_generate_summary 使用

        # 6. 记录 QA 事件质量埋点
        # 作用：将全链路指标持久化到 qa_events 表，供质量分析使用
        # 埋点失败不影响主流程（qa_event_service 内部已 catch all）
        total_time_ms = int((_time.time() - total_start) * 1000)
        qa_event_service.record_event(
            db=db,
            message_id=assistant_message.id,
            conversation_id=conversation.id,
            user_id=current_user.id,
            question=question_data.question,
            answer=result["answer"],
            metrics=result.get("metrics", {}),
            degraded=result.get("degraded", False),
            degrade_reason=result.get("degrade_reason"),
            total_time_ms=total_time_ms,
        )

        # 6.5 Prometheus 指标：记录总处理耗时（含 DB 操作）
        # 作用：监控从用户提问到返回答案的端到端耗时，供 Grafana 展示
        # intent_type 从结果中提取（无检索路径携带 intent 字段，检索路径默认 kb_query）
        from app.core.prometheus_metrics import record_total_duration
        intent_type = result.get("intent", {}).get("type", "kb_query")
        record_total_duration(intent_type, total_time_ms / 1000.0)

        # 7. 尝试生成历史摘要（记忆衰退机制）
        # 作用：当 turn_count 达到 SUMMARY_EVERY_N_TURNS 阈值时，用 LLM 压缩旧对话为摘要
        # 摘要生成失败不阻塞主流程（maybe_generate_summary 内部已 catch all）
        history_service.maybe_generate_summary(db, conversation)

        # 8. 返回结果
        response = {
            "answer": result["answer"],
            "sources": result["sources"],
            "conversation_id": conversation.id,
            "message_id": assistant_message.id,
            "degraded": result.get("degraded", False),
            "degrade_reason": result.get("degrade_reason"),
        }

        # 幂等性结果缓存（P0-7）
        # 作用：将首次处理结果缓存 10 分钟，后续相同 idempotency_key 的请求直接返回缓存
        # M-12 修复：缓存写入失败时记 warning 而非静默忽略，便于运维排查
        # 缓存失败不会影响本次响应，但后续相同 key 的请求会重复处理（降级为无缓存模式）
        if idempotency_result_key:
            cached = RedisManager.set(idempotency_result_key, response, ttl=600)
            if not cached:
                logger.warning(
                    f"幂等性结果缓存写入失败（user_id={current_user.id}, "
                    f"key={idempotency_result_key}），后续相同请求可能重复处理"
                )

        return response
    finally:
        # L-14: release on successful completion, rejection and unexpected errors.
        if idempotency_lock_key and idempotency_lock_token:
            RedisManager.release_lock(idempotency_lock_key, idempotency_lock_token)

# ============================================
# 提问（流式 SSE）
# ============================================

@router.post(
    "/ask/stream",
    summary="提问（流式输出）",
    # 限流：每分钟最多 RATE_LIMIT_ASK_PER_MINUTE 次提问
    # 作用：与非流式接口共享限流配额，防止单用户高频调用 LLM
    dependencies=[
        Depends(rate_limit("ask", per_minute=settings.RATE_LIMIT_ASK_PER_MINUTE)),
        Depends(chat_request_limit(), scope="request"),
    ],
)
def ask_question_stream(
    question_data: QuestionRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> StreamingResponse:
    """
    提问接口（流式输出）

    作用：
        流式返回 AI 的回答，实现打字机效果。
        使用 SSE（Server-Sent Events）协议。
        完成后记录全链路质量埋点。

    实现方式：
        1. 幂等性检查（可选，防止重复提交）
        2. 创建或获取对话
        3. 保存用户问题并提交事务（释放 DB 连接供 LLM 调用期间使用）
        4. 获取有效历史（含历史摘要，记忆衰退机制）
        5. 通过 StreamingResponse 发送数据块
        6. 流结束后保存 AI 回答 + 更新对话轮数 + 记录 QAEvent 埋点
        7. 尝试生成历史摘要（达到阈值时触发）

    请求体：
        {
            "question": "如何使用异步编程？",
            "conversation_id": null,
            "stream": true,
            "idempotency_key": "req-abc-123"
        }

    响应：
        SSE 格式，每行一个事件：
        data: {"type": "sources", "content": [...]}

        data: {"type": "chunk", "content": "异步"}

        data: {"type": "chunk", "content": "编程"}

        data: {"type": "done", "content": "完整回答...", "metrics": {...}}
    """
    import time as _time
    from app.services.history_service import history_service
    from app.services.intent_service import intent_service

    # 总耗时计时起点
    total_start = _time.time()

    # 0. 幂等性检查（P0-7：流式接口仅防止并发重复，不支持返回缓存）
    # 作用：防止前端重复提交导致并发的流式 LLM 调用
    scope = question_data.knowledge_scope
    document_ids = _scoped_documents(db, current_user, scope)
    idempotency_key = f'{scope}:{question_data.conversation_id or 0}:{question_data.idempotency_key}' if question_data.idempotency_key else None
    idempotency_lock_key = None
    idempotency_lock_token = None  # H-2: 锁唯一标识
    if idempotency_key:
        idempotency_lock_key = RedisKeys.idempotency_lock(
            current_user.id, idempotency_key
        )
        # H-2 修复：使用 acquire_lock 获取唯一 token
        # L-1 修复：TTL 使用配置项 IDEMPOTENCY_LOCK_TTL，必须 > LLM_TIMEOUT
        idempotency_lock_token = RedisManager.acquire_lock(idempotency_lock_key, ttl=settings.IDEMPOTENCY_LOCK_TTL)
        if idempotency_lock_token is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"error": {"code": "DUPLICATE_REQUEST", "message": "请求正在处理中，请勿重复提交"}},
            )

    # C-2 修复：同步校验和请求准备阶段发生异常也要释放幂等锁。
    try:
        _check_guest_budget(current_user)
        # 1. 创建或获取对话
        conversation = _get_or_create_conversation(
            db=db,
            user_id=current_user.id,
            conversation_id=question_data.conversation_id,
            knowledge_scope=scope,
            title=question_data.question[:20]
        )

        # 2. 保存用户问题
        user_message = Message(
            conversation_id=conversation.id,
            role="user",
            content=question_data.question,
        )
        db.add(user_message)
        # P0-4 修复：在调用 LLM 前提交用户消息，释放 DB 事务
        # 作用：原实现 db.flush() 仅发送 SQL 不提交事务，LLM 流式调用（数秒~数十秒）
        #       期间事务持续打开，导致连接池耗尽和 idle_in_transaction_session_timeout 超时
        # 修复：改为 db.commit() 提交事务释放连接，LLM 流式调用期间 DB 空闲
        db.commit()
        db.refresh(user_message)  # 刷新获取自增 ID
        db.refresh(conversation)  # 刷新 conversation

        # 3. 获取有效对话历史（记忆衰退机制）
        # 作用：history_service 返回 (近期历史, 历史摘要)
        #   - 近期历史：最近 N 轮完整对话
        #   - 历史摘要：旧对话压缩后的摘要（可能为 None）
        # summary 会注入到 LLM 消息中作为长期上下文，避免旧对话信息丢失
        history, summary = history_service.get_effective_history(
            db, conversation, exclude_message_id=user_message.id
        )
        db.commit()

        # 3.5 意图切换检测
        # 作用：检测用户是否相对于最近一次提问切换了话题
        #   - 切换时：summary 置 None（不注入旧摘要污染检索），intent_switched=True 传给 RAG
        #   - 未切换：正常使用 summary，intent_switched=False
        # 检测策略：Embedding 余弦相似度为主，关键词 Jaccard 为辅，失败保守不切换
        # 日志：意图切换的详细信息在 intent_service.detect_intent_switch 内部已记录
        intent_result = intent_service.detect_intent_switch(
            question_data.question, history
        )
        effective_summary = None if intent_result.switched else summary
    except Exception:
        # M-10: the stream never owns an open request transaction, including on disconnect.
        db.rollback()
        # C-2: 同步代码异常时释放幂等锁，允许用户立即重试
        # 作用：避免锁泄漏 300 秒阻塞后续相同 idempotency_key 的请求
        # H-2: 使用 release_lock 比对 token
        if idempotency_lock_key and idempotency_lock_token:
            RedisManager.release_lock(idempotency_lock_key, idempotency_lock_token)
        raise

    return _answer_stream(
        _Turn(conversation.id, user_message.id, question_data.question, current_user.id,
              current_user.user_type, total_start),
        history=history, summary=effective_summary, switched=intent_result.switched,
        document_ids=document_ids, rerank_mode=question_data.rerank_mode,
        idempotency_lock_key=idempotency_lock_key, idempotency_lock_token=idempotency_lock_token,
    )


# ============================================
# 重新生成（流式 SSE）
# ============================================

@router.post(
    "/regenerate/stream",
    summary="重新生成 AI 回答（流式输出）",
    # 限流：复用 ask 限流配额
    dependencies=[
        Depends(rate_limit("ask", per_minute=settings.RATE_LIMIT_ASK_PER_MINUTE)),
        Depends(chat_request_limit(), scope="request"),
    ],
)
def regenerate_answer_stream(
    request_data: RegenerateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> StreamingResponse:
    """保留原回答直至替换事务成功。单文档问题需通过原资料入口追问。"""
    from app.services.history_service import history_service
    from app.services.intent_service import intent_service

    total_start = time.time()

    # 0. 幂等性检查（仅防止并发重复）
    idempotency_key = (
        f"regen:{request_data.conversation_id}:{request_data.message_id or 0}:{request_data.idempotency_key}"
        if request_data.idempotency_key else None
    )
    idempotency_lock_key = None
    idempotency_lock_token = None
    if idempotency_key:
        idempotency_lock_key = RedisKeys.idempotency_lock(
            current_user.id, idempotency_key
        )
        idempotency_lock_token = RedisManager.acquire_lock(
            idempotency_lock_key, ttl=settings.IDEMPOTENCY_LOCK_TTL
        )
        if idempotency_lock_token is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"error": {"code": "DUPLICATE_REQUEST", "message": "请求正在处理中，请勿重复提交"}},
            )

    try:
        _check_guest_budget(current_user)
        # 1. 校验对话归属当前用户
        conversation = db.query(Conversation).filter(
            Conversation.id == request_data.conversation_id,
            Conversation.user_id == current_user.id,
            Conversation.is_active == True,
        ).first()

        if not conversation:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"error": {"code": "CONVERSATION_NOT_FOUND", "message": "对话不存在"}},
            )

        document_ids = _scoped_documents(db, current_user, conversation.knowledge_scope)

        query = db.query(Message).filter(Message.conversation_id == conversation.id, Message.role == "assistant")
        if request_data.message_id:
            query = query.filter(Message.id == request_data.message_id)
        target = query.order_by(Message.created_at.desc(), Message.id.desc()).first()
        if not target:
            raise HTTPException(404 if request_data.message_id else 400, detail={"error": {
                "code": "MESSAGE_NOT_FOUND", "message": "要重新生成的回答不存在，请刷新对话。",
            }})
        if target.document_chat_scope:
            raise HTTPException(409, detail={"error": {
                "code": "DOCUMENT_CHAT_REQUIRED", "message": "请继续阅读原文档后再提问。",
            }})
        # New replies link to their actual prompt. Old records may share the
        # exact timestamp with a prompt, so use the database ID to break ties.
        prompts = db.query(Message).filter(Message.conversation_id == conversation.id, Message.role == "user")
        prompt = prompts.filter(Message.id == target.parent_message_id).first() if target.parent_message_id else None
        if not prompt:
            prompt = prompts.filter(Message.id < target.id).order_by(Message.id.desc()).first()
        if not prompt or prompt.document_chat_scope:
            raise HTTPException(400, detail={"error": {
                "code": "NO_USER_MESSAGE", "message": "未找到对应的提问，请重新输入问题。",
            }})
        turn = _Turn(conversation.id, prompt.id, prompt.content, current_user.id, current_user.user_type,
                     total_start, target.id)
        history, summary = history_service.get_effective_history(db, conversation, before_message_id=prompt.id)
        # A more recent summary may include information from after an explicitly selected older reply.
        if db.query(Message.id).filter(Message.conversation_id == conversation.id, Message.id > target.id).first():
            summary = None
        db.commit()
        intent_result = intent_service.detect_intent_switch(turn.question, history)
        return _answer_stream(
            turn, history=history, summary=None if intent_result.switched else summary, switched=intent_result.switched,
            document_ids=document_ids, rerank_mode=request_data.rerank_mode,
            idempotency_lock_key=idempotency_lock_key, idempotency_lock_token=idempotency_lock_token,
        )
    except Exception:
        db.rollback()
        if idempotency_lock_key and idempotency_lock_token:
            RedisManager.release_lock(idempotency_lock_key, idempotency_lock_token)
        raise


def _increment_turn_count(db: Session, conversation_id: int) -> None:
    """
    原子递增对话轮数（C-3 修复）

    作用：
        使用 SQL UPDATE 原子递增 turn_count，避免 read-modify-write 竞态。
        原实现 `conversation.turn_count += 1` 在并发请求下会丢失更新
        （两个请求读到相同值，各自 +1 后写回，只增加 1 而非 2），
        导致记忆衰退机制（摘要生成时机）失效。

    实现方式：
        UPDATE conversations SET turn_count = turn_count + 1 WHERE id = :id
        数据库行锁保证原子性，并发请求各自 +1 不会丢失。

    注意：
        此方法不内部 commit，由调用方在适当时机 commit，
        以保证 turn_count 递增与消息保存的事务原子性。

    参数：
        db: Session - 数据库会话
        conversation_id: int - 对话ID

    使用示例：
        db.add(assistant_message)
        _increment_turn_count(db, conversation.id)
        db.commit()  # 一起提交消息和 turn_count
        db.refresh(conversation)  # 同步内存值供 maybe_generate_summary 使用
    """
    db.execute(
        update(Conversation)
        .where(Conversation.id == conversation_id)
        .values(turn_count=Conversation.turn_count + 1)
        .execution_options(synchronize_session=False)
    )


def _get_or_create_conversation(
    db: Session,
    user_id: int,
    conversation_id: Optional[int],
    title: str,
    knowledge_scope: str = 'all',
) -> Conversation:
    """
    获取或创建对话

    作用：
        如果提供了 conversation_id，则获取已有对话；
        否则创建新对话。

    参数：
        db: Session - 数据库会话
        user_id: int - 用户ID
        conversation_id: Optional[int] - 对话ID
        title: str - 新对话的标题

    返回：
        Conversation - 对话对象
    """
    if conversation_id:
        # 获取已有对话
        conversation = db.query(Conversation).filter(
            Conversation.id == conversation_id,
            Conversation.user_id == user_id,
            Conversation.is_active == True
        ).first()

        if not conversation:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"error": {"code": "CONVERSATION_NOT_FOUND", "message": "对话不存在"}}
            )
        if conversation.knowledge_scope != knowledge_scope:
            raise HTTPException(409, detail={'error': {'code': 'SCOPE_CHANGED', 'message': '变更问答范围需要新建对话。'}})
        return conversation
    else:
        # 创建新对话
        conversation = Conversation(
            user_id=user_id,
            title=title,
            knowledge_scope=knowledge_scope,
        )
        db.add(conversation)
        db.commit()
        db.refresh(conversation)
        return conversation


# ============================================
# 获取对话列表
# ============================================

def _database_timezone(db: Session) -> tzinfo:
    """Interpret timestamp-without-time-zone fields in the DB session's zone."""
    if db.get_bind().dialect.name == "sqlite":
        return timezone.utc  # SQLite CURRENT_TIMESTAMP
    name, seconds = db.query(
        func.current_setting("TimeZone"), func.extract("timezone", func.now()),
    ).one()
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        # PostgreSQL also permits fixed offsets and non-IANA names.
        return timezone(timedelta(seconds=int(seconds)))


@router.get(
    "/conversations",
    response_model=ConversationListResponse,
    summary="获取对话列表"
)
def list_conversations(
    # M-7 修复：新增分页参数，防止用户对话过多时全量返回导致性能问题
    # 作用：原实现 .all() 全量返回，对话数多时消耗内存和带宽
    page: int = Query(default=1, ge=1, description="页码，从 1 开始"),
    page_size: int = Query(default=20, ge=1, le=100, description="每页数量，1-100"),
    # D4-02 游标分页：可选 cursor 参数，传入时使用游标分页（向后兼容 offset/limit）
    # 作用：大数据量时避免 offset 深翻页性能退化
    cursor: Optional[int] = Query(
        None, ge=1, description="游标（上一页最后一条对话ID，传入时使用游标分页）"
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
    search: Annotated[str, Query(max_length=200, description="按对话标题搜索")] = "",
) -> Any:
    """
    获取用户的对话列表（分页 + 游标分页）

    作用：
        返回当前用户的对话列表，按最后更新时间倒序，支持分页。
        传入 cursor 参数时使用游标分页（向后兼容 offset/limit）。

    查询参数：
        - page: 页码，默认 1（cursor 模式下忽略）
        - page_size: 每页数量，默认 20，最大 100
        - cursor: 游标（可选，传入时使用游标分页）

    响应（200）：
        {
            "items": [...],
            "total": 100,
            "page": 1,
            "page_size": 20,
            "next_cursor": null
        }
    """
    query = db.query(Conversation).filter(
        Conversation.user_id == current_user.id,
        Conversation.is_active == True
    )

    title = search.strip()
    if title:
        query = query.filter(func.lower(Conversation.title).contains(title.lower(), autoescape=True))
    total = query.count()

    # The first page and subsequent pages must share the same ordering. A
    # recently updated old conversation may have a small primary key.
    if cursor:
        if not query.with_entities(Conversation.id).filter(Conversation.id == cursor).first():
            raise HTTPException(409, detail={"error": {
                "code": "CONVERSATION_CURSOR_EXPIRED", "message": "对话记录已变化，请刷新列表后再试。",
            }})
        # Compare timestamps in the database. A round trip through datetime can
        # change the precision of a server default and repeat the first page.
        anchor = aliased(Conversation)
        stamp = anchor.updated_at
        query = query.join(anchor, anchor.id == cursor).filter(
            anchor.user_id == current_user.id, anchor.is_active.is_(True),
            or_(
                Conversation.updated_at < stamp,
                (Conversation.updated_at == stamp) & (Conversation.id < cursor),
                Conversation.updated_at.is_(None) & (stamp.is_not(None) | (Conversation.id < cursor)),
            ),
        )
    query = query.order_by(Conversation.updated_at.desc().nullslast(), Conversation.id.desc())
    if not cursor:
        query = query.offset((page - 1) * page_size)
    rows = query.limit(page_size + 1).all()
    zone = _database_timezone(db) if rows else None
    conversations = [ConversationSummary.model_validate(row, context=zone) for row in rows[:page_size]]
    next_cursor = conversations[-1].id if len(rows) > page_size else None

    return {
        "items": conversations,
        "total": total,
        "page": page,
        "page_size": page_size,
        "next_cursor": next_cursor,
    }


# ============================================
# 获取对话详情
# ============================================

@router.get(
    "/conversations/{conversation_id}",
    response_model=ConversationResponse,
    summary="获取对话详情"
)
def get_conversation(
    # L-4 修复：路径参数正整数校验，防止 conversation_id=0 或负数导致异常查询
    conversation_id: int = Path(..., ge=1, description="对话ID（正整数）"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> Any:
    """
    获取对话详情（包含所有消息）

    作用：
        返回指定对话的详细信息，包括所有历史消息。
        用于前端回溯对话历史。

    路径参数：
        - conversation_id: 对话ID

    错误：
        404: 对话不存在
    """
    conversation = db.query(Conversation).filter(
        Conversation.id == conversation_id,
        Conversation.user_id == current_user.id,
        Conversation.is_active == True
    ).first()

    if not conversation:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error": {"code": "CONVERSATION_NOT_FOUND", "message": "对话不存在"}}
        )

    return ConversationResponse.model_validate(conversation, context=_database_timezone(db))


# ============================================
# 删除对话
# ============================================

@router.delete(
    "/conversations/{conversation_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="删除对话"
)
def delete_conversation(
    # L-4 修复：路径参数正整数校验，防止 conversation_id=0 或负数导致异常查询
    conversation_id: int = Path(..., ge=1, description="对话ID（正整数）"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
) -> None:
    """
    删除对话（软删除）

    作用：
        将对话标记为非活跃（is_active=False），不真正删除数据。
        这样可以保留数据用于审计。

    路径参数：
        - conversation_id: 对话ID
    """
    conversation = db.query(Conversation).filter(
        Conversation.id == conversation_id,
        Conversation.user_id == current_user.id
    ).first()

    if not conversation:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"error": {"code": "CONVERSATION_NOT_FOUND", "message": "对话不存在"}}
        )

    # 软删除
    conversation.is_active = False
    db.commit()
