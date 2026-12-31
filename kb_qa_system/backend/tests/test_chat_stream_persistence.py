"""Exercise SSE receipts and replacement transactions without calling providers."""
import asyncio
import json
from datetime import datetime, timedelta, timezone
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event, inspect
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool
from test_ops import live, seeded  # noqa: F401 opt-in loopback PostgreSQL fixture

from app.api.routes import chat
from app.core import database
from app.models import User
from app.models.conversation import Conversation, Message
from app.schemas.chat import ConversationListResponse, ConversationResponse, QuestionRequest, RegenerateRequest
from app.services.history_service import history_service


@pytest.fixture
def scenario(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(conn, _):
        conn.execute("PRAGMA foreign_keys = ON")

    database.Base.metadata.create_all(engine)
    try:
        yield from prepare(monkeypatch, engine)
    finally:
        engine.dispose()

def test_search_and_cursor_ties_work_for_recently_updated_old_records(scenario):
    db, user, _, _ = scenario
    other = User(username="other", email="other@example.test", hashed_password="unused")
    db.add(other)
    db.flush()
    older, recent = datetime(2026, 5, 2), datetime(2026, 6, 2)
    for n in range(40):
        db.add(Conversation(user_id=user.id, title=f"Report%_{n}", updated_at=recent if n < 13 else older))
    db.add(Conversation(user_id=user.id, title="Report111", updated_at=recent))
    db.add(Conversation(user_id=user.id, title="Report%_hidden", is_active=False))
    foreign = Conversation(user_id=other.id, title="Report%_hidden")
    db.add(foreign)
    db.commit()
    cursor, names = None, []
    for page in range(1, 6):
        result = chat.list_conversations(page, 8, cursor, db, user, search="REPORT%_")
        assert result["total"] == 40
        names.extend(row.title for row in result["items"])
        cursor = result["next_cursor"]
        assert bool(cursor) == (page < 5)
    assert names == [f"Report%_{n}" for n in (*range(12, -1, -1), *range(39, 12, -1))]
    with pytest.raises(HTTPException) as denied:
        chat.list_conversations(1, 8, foreign.id, db, user)
    assert denied.value.status_code == 409


def test_default_timestamp_precision_does_not_repeat_first_page(scenario):
    db, user, _, _ = scenario
    db.add_all([Conversation(user_id=user.id, title=f"entry {n}") for n in range(25)])
    db.commit()
    first = chat.list_conversations(1, 20, None, db, user)
    second = chat.list_conversations(2, 20, first["next_cursor"], db, user)
    assert len(second["items"]) == 5 and second["next_cursor"] is None
    assert len({row.id for row in first["items"] + second["items"]}) == 25


def prepare(monkeypatch, engine):
    from app.services import rag_chain
    from app.services.intent_service import intent_service

    factory = sessionmaker(bind=engine, expire_on_commit=False, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", factory)
    monkeypatch.setattr(intent_service, "detect_intent_switch", lambda *_: SimpleNamespace(switched=False))
    locks = set()

    def acquire(key, ttl):
        assert ttl and key not in locks
        locks.add(key)
        return "test"

    monkeypatch.setattr(chat.RedisManager, "acquire_lock", acquire)
    monkeypatch.setattr(chat.RedisManager, "release_lock", lambda key, token: locks.remove(key))

    class LocalRag:
        mode = "normal"
        reply = "初次回答"
        calls = []

        async def ask_stream(self, **kwargs):
            self.calls.append(kwargs)
            yield {"type": "sources", "content": [{"title": "示例资料", "content": "摘录", "score": 0.8}]}
            if self.mode == "empty":
                yield {"type": "done", "content": " "}
                return
            yield {"type": "chunk", "content": "正在生成"}
            if self.mode == "fail":
                raise RuntimeError("internal-only")
            if self.mode == "truncate":
                return
            if self.mode == "error":
                yield {"type": "error", "content": "internal-only"}
                return
            yield {"type": "done", "content": self.reply, "degraded": self.mode == "unavailable",
                   "degrade_reason": "llm_unavailable" if self.mode == "unavailable" else None}

    rag = LocalRag()
    monkeypatch.setattr(rag_chain, "get_rag_chain", lambda: rag)
    with factory() as db:
        user = User(username="reader", email="reader@example.test", hashed_password="placeholder", is_active=True)
        db.add(user)
        db.commit()
        yield db, user, rag, locks
    assert locks == set()


async def collect(response):
    return [json.loads(entry.removeprefix("data: ")) async for entry in response.body_iterator]


async def first(scenario):
    db, user, rag, locks = scenario
    result = chat.ask_question_stream(QuestionRequest(question="起始问题", idempotency_key="first"), db, user)
    assert not db.in_transaction()
    events = await collect(result)
    assert [e["type"] for e in events] == ["sources", "chunk", "done"]
    assert events[0]["question_id"] == events[-1]["question_id"]
    assert not locks and len(rag.calls) == 1
    answer = db.get(Message, events[-1]["message_id"])
    assert answer.content == "初次回答" and answer.parent_message_id == events[-1]["question_id"]
    db.commit()
    return events[-1]


def regenerate(scenario, receipt, key="next"):
    db, user, _, _ = scenario
    response = chat.regenerate_answer_stream(RegenerateRequest(
        conversation_id=receipt["conversation_id"], message_id=receipt["message_id"], idempotency_key=key,
    ), db, user)
    assert not db.in_transaction()
    return response


@pytest.mark.asyncio
async def test_committed_ids_scopes_and_repeated_replacement(scenario):
    db, user, rag, locks = scenario
    receipt = await first(scenario)
    for number in range(3):
        rag.reply = f"回答{number}"
        response = regenerate(scenario, receipt)
        assert db.get(Message, receipt["message_id"]).content == receipt["content"]
        db.commit()
        events = await collect(response)
        assert events[-1]["type"] == "done"
        assert events[-1]["message_id"] != receipt["message_id"]
        receipt = events[-1]
        assert rag.calls[-1]["question"] == "起始问题" and rag.calls[-1]["conversation_history"] == []
        db.expire_all()
        detail = chat.get_conversation(receipt["conversation_id"], db, user)
        saved = ConversationResponse.model_validate(detail)
        assert [r.content for r in saved.messages] == ["起始问题", rag.reply]
        assert saved.messages[1].is_regenerated and saved.messages[1].id == receipt["message_id"]
        assert saved.updated_at.tzinfo == saved.messages[1].created_at.tzinfo == timezone.utc
        assert db.get(Conversation, receipt["conversation_id"]).turn_count == 1 and not locks
        db.commit()
    db.expunge_all()
    entry = db.get(Conversation, receipt["conversation_id"])
    rows = chat.list_conversations(1, 20, None, db, user)
    result = ConversationListResponse.model_validate(rows).model_dump()
    assert "messages" not in result["items"][0] and "messages" in inspect(entry).unloaded
    assert result["items"][0]["updated_at"].tzinfo == timezone.utc


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["fail", "error", "truncate", "empty", "unavailable", "storage", "cancel"])
async def test_regeneration_never_removes_the_old_message_on_failure(scenario, monkeypatch, mode):
    db, _, rag, locks = scenario
    receipt = await first(scenario)
    rag.mode = mode
    response = regenerate(scenario, receipt)
    if mode == "storage":
        def reject(*_):
            raise RuntimeError("internal-only")
        monkeypatch.setattr(chat, "_commit_reply", reject)
    if mode == "cancel":
        stream = response.body_iterator
        await anext(stream)
        await anext(stream)
        await stream.aclose()
    else:
        events = await collect(response)
        assert events[-1]["type"] == "error"
        assert "internal-only" not in str(events)
        assert all(e["type"] != "done" for e in events)
    assert not locks
    db.expire_all()
    assert db.get(Message, receipt["message_id"]).content == "初次回答"
    assert db.query(Message).count() == 2
    assert db.get(Conversation, receipt["conversation_id"]).turn_count == 1


@pytest.mark.asyncio
async def test_two_stale_requests_cannot_overwrite_the_first_commit(scenario):
    db, _, rag, _ = scenario
    receipt = await first(scenario)
    first_try = regenerate(scenario, receipt, "one")
    stale = regenerate(scenario, receipt, "two")
    rag.reply = "保存的结果"
    assert (await collect(first_try))[-1]["type"] == "done"
    rag.reply = "丢弃的过期结果"
    assert (await collect(stale))[-1]["type"] == "error"
    assert db.query(Message).filter_by(role="assistant").one().content == "保存的结果"


@pytest.mark.asyncio
async def test_initial_error_is_marked_partial_and_can_be_regenerated(scenario):
    db, user, rag, _ = scenario
    rag.mode = "fail"
    response = chat.ask_question_stream(QuestionRequest(question="发生错误"), db, user)
    receipt = (await collect(response))[-1]
    assert receipt["type"] == "error"
    partial = db.get(Message, receipt["message_id"])
    assert partial.is_degraded and partial.degrade_reason == "stream_error"
    assert partial.content == "正在生成"
    rag.mode = "normal"
    assert (await collect(regenerate(scenario, receipt)))[-1]["type"] == "done"
    assert db.query(Message).count() == 2


@pytest.mark.asyncio
async def test_document_turns_are_not_replayed_by_regular_chat(scenario):
    db, user, rag, _ = scenario
    receipt = await first(scenario)
    reply = db.get(Message, receipt["message_id"])
    prompt = db.get(Message, receipt["question_id"])
    prompt.document_chat_scope = reply.document_chat_scope = "document-scope"
    db.commit()
    with pytest.raises(HTTPException) as required:
        regenerate(scenario, receipt)
    assert required.value.status_code == 409
    result = await collect(chat.ask_question_stream(
        QuestionRequest(question="普通问题", conversation_id=receipt["conversation_id"]), db, user))
    assert result[-1]["type"] == "done"
    assert rag.calls[-1]["conversation_history"] == []
    assert len(rag.calls) == 2


@pytest.mark.asyncio
async def test_disabled_conversation_and_guest_limits_release_locks(scenario, monkeypatch):
    db, user, _, locks = scenario
    receipt = await first(scenario)
    db.get(Conversation, receipt["conversation_id"]).is_active = False
    db.commit()
    with pytest.raises(HTTPException) as missing:
        regenerate(scenario, receipt)
    assert missing.value.status_code == 404 and not locks
    user.user_type = "guest"
    db.commit()
    monkeypatch.setattr(chat.RedisManager, "get", lambda _: chat.settings.GUEST_QUESTION_LIMIT)
    for handler in (chat.ask_question_stream, chat.ask_question):
        with pytest.raises(HTTPException) as full:
            handler(QuestionRequest(question="测试", idempotency_key="quota"), db, user)
        assert full.value.status_code == 429 and not locks
    with pytest.raises(HTTPException) as full:
        regenerate(scenario, receipt)
    assert full.value.status_code == 429 and not locks


def test_summary_releases_connection_and_ignores_late_refresh(scenario, monkeypatch):
    db, user, _, _ = scenario
    monkeypatch.setattr(chat.settings, "ENABLE_HISTORY_SUMMARY", True)
    monkeypatch.setattr(chat.settings, "CONVERSATION_HISTORY_LIMIT", 1)
    conversation = Conversation(user_id=user.id, title="summary", turn_count=100)
    db.add(conversation)
    db.flush()
    for n in range(4):
        db.add(Message(conversation_id=conversation.id, role="user", content=f"测试{n}"))
    db.commit()

    def summarize(*_):
        assert not db.in_transaction()
        with database.SessionLocal() as writer:
            writer.get(Conversation, conversation.id).turn_count += 1
            writer.commit()
        return "过期的摘要"

    monkeypatch.setattr(history_service, "_call_llm_for_summary", summarize)
    history_service.maybe_generate_summary(db, conversation)
    db.refresh(conversation)
    assert conversation.summary is None and conversation.turn_count == 101


def test_postgres_concurrent_replacements_use_real_foreign_keys(live, monkeypatch):  # noqa: F811
    cfg, _ = live
    cfg = seeded(cfg)
    engine = create_engine(cfg.DATABASE_URL, connect_args={"options": "-c timezone=Asia/Shanghai"})
    try:
        for scenario in prepare(monkeypatch, engine):
            db, _, rag, locks = scenario
            receipt = asyncio.run(first(scenario))
            rag.reply = "新回答"
            sync = Barrier(2, timeout=10)
            original = chat._commit_reply

            def concurrent(*args):
                sync.wait()
                return original(*args)

            monkeypatch.setattr(chat, "_commit_reply", concurrent)
            requests = [regenerate(scenario, receipt, key) for key in ("a", "b")]
            with ThreadPoolExecutor(2) as pool:
                outcomes = list(pool.map(lambda res: asyncio.run(collect(res)), requests))
            assert sorted(batch[-1]["type"] for batch in outcomes) == ["done", "error"]
            assert not locks and engine.pool.checkedout() == 0
            assert db.query(Message).filter_by(role="assistant").one().content == "新回答"
            assert db.get(Conversation, receipt["conversation_id"]).turn_count == 1
            db.expire_all()
            detail = chat.get_conversation(receipt["conversation_id"], db, scenario[1])
            listing = chat.list_conversations(1, 20, None, db, scenario[1])["items"][0]
            assert detail.updated_at == listing.updated_at >= detail.messages[-1].created_at
            assert listing.updated_at.utcoffset() == detail.messages[-1].created_at.utcoffset() == timedelta(hours=8)
            assert abs((datetime.now(timezone.utc) - detail.updated_at).total_seconds()) < 60
    finally:
        engine.dispose()
