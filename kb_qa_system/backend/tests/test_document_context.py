"""End-to-end document chat handlers against a disposable DB and local model."""
import copy
import io
import json

import pytest
from fastapi import HTTPException, UploadFile
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.routes import document_chat as endpoint
from app.core import database
from app.models import Document, DocumentChunk, User
from app.models.conversation import Conversation, Message
from app.schemas.document_chat import (
    DocumentChatRequest, DocumentFromLibraryRequest, FindDocumentTextRequest, ResumeDocumentRequest,
)
from app.services.document_context import CONTEXT_CHARS, pack_text, read_context, unpack_text


def long_text():
    return "".join(f"第{i}章 普通条款和示例材料。\n" for i in range(12000))


def test_full_text_and_compressed_session_roundtrip():
    for text in ["正文", "a" * CONTEXT_CHARS, long_text() + "END"]:
        packed = pack_text(text)
        assert ("text" in packed) == (len(text) <= CONTEXT_CHARS)
        assert unpack_text(packed) == text
    assert not unpack_text({"compressed_text": "unexpected data!"})
    assert not unpack_text({"compressed_text": pack_text(long_text())["compressed_text"][:-20]})
    assert not unpack_text({"text": []})
    with pytest.raises(ValueError, match="16 MiB"):
        pack_text("x" * (16 * 1024 * 1024 + 1))
    with pytest.raises(ValueError):
        pack_text("  ")
    assert read_context("短文", "总结").text == "短文"
    assert read_context("短文", "总结").excerpts == []


@pytest.mark.parametrize(("needle", "question"), [
    ("海松计划的验收编号是红桦", "海松计划的验收编号是什么？"),
    ("MixedCase reference albatross", "Where is the ALBATROSS reference?"),
    ("交付凭证ZX19348已生效", "ZX19348的交付凭证呢？"),
])
def test_whole_document_ranking_and_boundaries(needle, question):
    # Place a match across a block boundary far beyond the old 50k prefix.
    body = long_text()
    start = 87_000 - len(needle) // 2
    text = "START" + body[5:start] + needle + body[start:] + "TAIL"
    overview = read_context(text, question, mode="overview")
    assert needle not in overview.text
    reading = read_context(text, question)
    assert needle in reading.text
    assert "START" in reading.text and "TAIL" in reading.text
    assert len(reading.text) <= CONTEXT_CHARS
    assert all(a.end <= b.start for a, b in zip(reading.excerpts, reading.excerpts[1:]))
    for item in reading.excerpts:
        source = item.source()
        assert text[source["start"] - 1:source["end"]] == item.text == source["text"]
    assert needle in read_context(text, "然后呢？", previous_question=question).text


def test_ranges_are_inclusive_and_count_unicode_code_points():
    text = "🍊甲乙丙" + long_text() + "尾"
    part = read_context(text, "解释", mode="range", start=2, end=3)
    assert part.excerpts[0].source() == {"kind": "document_excerpt", "start": 2, "end": 3, "text": "甲乙"}
    assert read_context(text, "末尾", mode="range", start=len(text), end=len(text)).excerpts[0].text == text[-1]


@pytest.mark.parametrize(("mode", "start", "end"), [
    ("range", True, 3), ("range", 0, 2), ("range", 2, 1), ("range", 1, 50001), ("range", None, 1),
    ("range", 1000000, 1000002), ("auto", 10, 12), ("overview", 1, None), ("invalid", None, None),
])
def test_bad_ranges_are_not_silently_substituted(mode, start, end):
    with pytest.raises(ValueError):
        read_context(long_text(), "question", mode=mode, start=start, end=end)


@pytest.fixture
def fixture(monkeypatch, tmp_path):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    database.Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    monkeypatch.setattr(database, "SessionLocal", factory)
    monkeypatch.setattr(endpoint.settings, "UPLOAD_DIR", str(tmp_path))
    cache = {}
    called = []

    def put(key, value, ttl):
        assert ttl == 3600
        cache[key] = copy.deepcopy(value)
        return True

    monkeypatch.setattr(endpoint.RedisManager, "set", put)
    monkeypatch.setattr(endpoint.RedisManager, "get", lambda key: copy.deepcopy(cache.get(key)))
    monkeypatch.setattr(endpoint.RedisManager, "delete", lambda key: cache.pop(key, None))

    class Model:
        async def astream(self, messages):
            called.append(messages)
            yield "回"
            yield "答"

    monkeypatch.setattr(endpoint, "get_llm_service", Model)
    with factory() as db:
        user = User(id=1, username="reader", email="reader@example.test", hashed_password="unused", is_active=True)
        doc = Document(id=1, user_id=1, title="Title", file_name="long.txt", file_type=".txt", file_size=100,
                       file_path="fixture", status="completed", content=long_text(), visibility="private")
        db.add_all([user, doc])
        db.flush()
        for index, kind in [(2, "image_description"), (1, "table")]:
            db.add(DocumentChunk(document_id=doc.id, content=f"appendix_{index}", metadata_={"chunk_type": kind},
                                 chunk_index=index))
        db.commit()
        yield db, user, doc, cache, called
    engine.dispose()


async def ask(db, user, session, question="文末附表", **kwargs):
    request = DocumentChatRequest(session_id=session.session_id, question=question, **kwargs)
    response = endpoint.ask_document_stream(request, db, user)
    assert not db.in_transaction()
    return [json.loads(line.removeprefix("data: ")) async for line in response.body_iterator]


@pytest.mark.asyncio
async def test_library_reloads_on_each_turn_preserves_extras_and_isolates_history(fixture):
    db, user, doc, cache, calls = fixture
    def start():
        return endpoint.select_document_from_library(DocumentFromLibraryRequest(document_id=doc.id), db, user)

    session = start()
    assert session.context_mode == "excerpts" and session.char_count > 50000 and not session.truncated
    data = cache["doc_chat:" + session.session_id]
    assert "text" not in data and "compressed_text" not in data
    events = await ask(db, user, session)
    assert [event["type"] for event in events] == ["sources", "chunk", "chunk", "done"]
    assert "appendix_2" in events[0]["content"][-1]["text"]
    assert "appendix_1" in calls[0][-1].content and "appendix_2" in calls[0][-1].content
    assert len(calls[0][-1].content) < 50100
    conv = events[-1]["conversation_id"]
    assert db.query(Message).count() == 2
    assert f"doc_chat:{session.session_id}:history:{conv}" not in cache
    follow = await ask(db, user, session, "接下来呢", conversation_id=conv, reading_mode="range",
                       start_char=session.char_count - 9, end_char=session.char_count)
    assert follow[0]["content"][0]["text"] == "appendix_2"
    assert calls[1][1].content == "文末附表" and calls[1][2].content == "回答"
    assert "appendix_1" not in calls[1][-1].content
    with pytest.raises(HTTPException) as conflict:
        await ask(db, user, start(), conversation_id=conv)
    assert conflict.value.status_code == 409 and len(calls) == 2
    assert db.query(Conversation).count() == 1
    doc.content += "changed"
    db.commit()
    with pytest.raises(HTTPException) as changed:
        await ask(db, user, session, conversation_id=conv)
    assert changed.value.status_code == 409
    assert "doc_chat:" + session.session_id not in cache
    assert f"doc_chat:{session.session_id}:history:{conv}" not in cache
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_upload_keeps_the_end_and_expires_without_downloading_any_model(fixture, tmp_path):
    db, user, _, cache, calls = fixture
    upload = UploadFile(file=io.BytesIO((long_text() + "\n文末编码 ABC098765").encode()), filename="long.txt")
    session = await endpoint.upload_document_for_chat(upload, user)
    assert session.context_mode == "excerpts" and not session.truncated
    assert list(tmp_path.iterdir()) == []
    key = "doc_chat:" + session.session_id
    assert "compressed_text" in cache[key]
    with pytest.raises(HTTPException) as invalid:
        await ask(db, user, session, reading_mode="range", start_char=1, end_char=50001)
    assert invalid.value.status_code == 400 and db.query(Conversation).count() == 0
    with pytest.raises(HTTPException) as other:
        await ask(db, User(id=88), session)
    assert other.value.status_code == 404 and key in cache
    events = await ask(db, user, session, "文末编码是什么？")
    assert events[-1]["type"] == "done" and "ABC098765" in calls[0][-1].content
    assert "ABC098765" in events[0]["content"][-1]["text"]
    cache.pop(key)
    with pytest.raises(HTTPException) as expired:
        await ask(db, user, session)
    assert expired.value.status_code == 404 and len(calls) == 1


@pytest.mark.asyncio
async def test_short_and_legacy_sessions_keep_the_normal_stream_format(fixture):
    db, user, _, cache, calls = fixture
    session = endpoint._create_session(name="short.txt", extension=".txt", size=6, text="短文", user_id=user.id)
    assert session.context_mode == "full" and session.char_count == 2
    cache["doc_chat:" + session.session_id] = {"user_id": user.id, "text": "短文", "file_name": "short.txt"}
    events = await ask(db, user, session)
    assert [event["type"] for event in events] == ["chunk", "chunk", "done"]
    assert "短文" in calls[0][-1].content


@pytest.mark.asyncio
async def test_withdrawals_do_not_expose_cached_history_or_sources(fixture):
    db, user, doc, cache, calls = fixture
    session = endpoint.select_document_from_library(DocumentFromLibraryRequest(document_id=doc.id), db, user)
    events = await ask(db, user, session)
    doc.status = "low_quality"
    db.commit()
    with pytest.raises(HTTPException) as revoked:
        await ask(db, user, session, conversation_id=events[-1]["conversation_id"])
    assert revoked.value.status_code == 404 and len(calls) == 1
    assert not cache

def uploaded(user, text="临时文档"):
    return endpoint._create_session(name="upload.txt", extension=".txt", size=len(text.encode()), text=text, user_id=user.id)


def find(db, user, session, keyword, after=0):
    request = FindDocumentTextRequest(session_id=session.session_id, keyword=keyword, after=after)
    return endpoint.find_document_text(request, db, user)


def test_find_literal_unicode_paging_and_upload_expiry_do_not_create_a_chat(fixture):
    db, user, _, cache, calls = fixture
    marker = "Q.*[1]🍋"
    text = ("甲İ😀" * 1500).join([marker] * 17)
    session = uploaded(user, text)
    assert session.can_search
    before = copy.deepcopy(cache)
    first = find(db, user, session, "  " + marker.lower() + " ")
    second = find(db, user, session, marker, first["next_cursor"])
    last = find(db, user, session, marker, second["next_cursor"])
    assert [len(page["items"]) for page in (first, second, last)] == [8, 8, 1]
    assert last["next_cursor"] is None
    hits = first["items"] + second["items"] + last["items"]
    assert [hit["match_start"] for hit in hits] == [i * (4500 + len(marker)) + 1 for i in range(17)]
    assert hits[0]["start"] == 1 and hits[-1]["end"] == len(text)
    for hit in hits:
        assert text[hit["match_start"] - 1:hit["match_end"]] == marker
        assert hit["text"] == text[hit["start"] - 1:hit["end"]]
        assert len(hit["text"]) <= 1000 + len(marker)
        part = read_context(text, "说明", mode="range", start=hit["start"], end=hit["end"])
        assert part.excerpts[0].text == hit["text"]
    assert find(db, user, session, "Q.*[9]") == {"items": [], "next_cursor": None}
    assert find(db, user, session, marker, len(text)) == {"items": [], "next_cursor": None}
    with pytest.raises(HTTPException) as invalid:
        find(db, user, session, marker, len(text) + 1)
    assert invalid.value.status_code == 400
    with pytest.raises(HTTPException) as other:
        find(db, User(id=42), session, marker)
    assert other.value.status_code == 404 and cache == before
    cache.clear()
    with pytest.raises(HTTPException) as expired:
        find(db, user, session, marker)
    assert expired.value.status_code == 404
    assert not calls and db.query(Conversation).count() == db.query(Message).count() == 0


@pytest.mark.parametrize("change", ["low_quality", "deleted", "changed", "tables", "permission"])
def test_find_on_library_rechecks_source_on_every_page(fixture, change, monkeypatch):
    db, user, doc, cache, calls = fixture
    session = endpoint.select_document_from_library(DocumentFromLibraryRequest(document_id=doc.id), db, user)
    hit = find(db, user, session, "APPENDIX_2")["items"][0]
    assert hit["end"] == hit["match_end"] == session.char_count
    after = find(db, user, session, "普通条款")["next_cursor"]
    assert after
    if change == "permission":
        monkeypatch.setattr(endpoint.permission_service, "can_access_document", lambda *args: False)
    elif change == "tables":
        db.query(DocumentChunk).filter_by(chunk_index=1).one().content += "更新"
    elif change == "changed":
        doc.content += "更新"
    elif change == "deleted":
        doc.is_deleted = True
    else:
        doc.status = change
    db.commit()
    with pytest.raises(HTTPException) as invalid:
        find(db, user, session, "普通条款", after)
    assert invalid.value.status_code == (409 if change in {"changed", "tables"} else 404)
    assert not cache and not calls and db.query(Conversation).count() == 0


@pytest.mark.parametrize(("keyword", "after"), [("  ", 0), ("x" * 151, 0), ("x", -1), ("x", True)])
def test_find_request_validates_keyword_and_cursor(keyword, after):
    with pytest.raises(ValueError):
        FindDocumentTextRequest(session_id="s", keyword=keyword, after=after)


@pytest.mark.asyncio
async def test_ordinary_chat_only_includes_completed_turns_from_the_same_attachment(fixture):
    db, user, _, cache, calls = fixture
    general = Conversation(user_id=user.id, title="general", metadata_={"unrelated": "unchanged"})
    db.add(general)
    db.flush()
    db.add_all([Message(role=role, conversation_id=general.id, content="普通消息") for role in ("user", "assistant")])
    db.commit()
    first, other = uploaded(user), uploaded(user, "第二份")
    a = await ask(db, user, first, "首份资料提问", conversation_id=general.id, new_attachment=True)
    b = await ask(db, user, other, "另一份资料提问", conversation_id=general.id, new_attachment=True)
    assert a[-1]["conversation_id"] == b[-1]["conversation_id"] == general.id
    assert len(calls[0]) == len(calls[1]) == 2
    assert general.metadata_["unrelated"] == "unchanged"
    assert not any("history:" in key for key in cache)
    c = await ask(db, user, first, "追问", conversation_id=general.id)
    assert c[-1]["conversation_id"] == general.id and len(calls[2]) == 4
    assert [m.content for m in calls[2][1:3]] == ["首份资料提问", "回答"]
    assert db.query(Conversation).count() == 1
    assert db.get(Message, c[-1]["message_id"]).parent_message_id == c[-1]["question_id"]


@pytest.mark.asyncio
async def test_dedicated_chat_explicit_new_attachment_preserves_old_thread(fixture):
    db, user, _, _, calls = fixture
    first, other = uploaded(user), uploaded(user, "第二份")
    thread = (await ask(db, user, first))[-1]["conversation_id"]
    with pytest.raises(HTTPException) as mismatch:
        await ask(db, user, other, conversation_id=thread)
    assert mismatch.value.status_code == 409
    new = await ask(db, user, other, conversation_id=thread, new_attachment=True)
    assert new[-1]["conversation_id"] != thread and len(calls[-1]) == 2
    assert db.query(Conversation).count() == 2
    assert db.query(Message).filter_by(conversation_id=thread).count() == 2


@pytest.mark.asyncio
async def test_explicit_upload_resume_never_extends_the_session_or_discloses_a_token(fixture):
    db, user, _, cache, calls = fixture
    session = uploaded(user)
    conv_id = (await ask(db, user, session, "首次"))[-1]["conversation_id"]
    resume = ResumeDocumentRequest(conversation_id=conv_id)
    row = db.get(Conversation, conv_id)
    assert row.document_reader == "upload"
    assert session.session_id not in json.dumps(row.metadata_)
    before = copy.deepcopy(cache)
    with pytest.raises(HTTPException) as denied:
        endpoint.resume_document_chat(resume, db, User(id=9))
    assert denied.value.status_code == 404
    assert endpoint.resume_document_chat(resume, db, user) == session and cache == before
    assert len(calls) == 1
    cache.pop("doc_chat:" + session.session_id)
    with pytest.raises(HTTPException) as expired:
        endpoint.resume_document_chat(resume, db, user)
    assert expired.value.status_code == 404 and len(calls) == 1


@pytest.mark.asyncio
async def test_explicit_library_resume_without_cache_checks_source_version_and_user(fixture):
    db, user, doc, cache, calls = fixture
    session = endpoint.select_document_from_library(DocumentFromLibraryRequest(document_id=doc.id), db, user)
    conv_id = (await ask(db, user, session, "首次"))[-1]["conversation_id"]
    assert db.get(Conversation, conv_id).document_reader == "library"
    resume = ResumeDocumentRequest(conversation_id=conv_id)
    cache.clear()
    restored = endpoint.resume_document_chat(resume, db, user)
    assert restored.session_id != session.session_id and len(calls) == 1
    await ask(db, user, restored, "之后", conversation_id=conv_id)
    assert len(calls[1]) == 4 and calls[1][1].content == "首次"
    doc.content += "更新"
    db.commit()
    with pytest.raises(HTTPException) as changed:
        endpoint.resume_document_chat(resume, db, user)
    assert changed.value.status_code == 409
    doc.is_deleted = True
    db.commit()
    with pytest.raises(HTTPException) as gone:
        endpoint.resume_document_chat(resume, db, user)
    assert gone.value.status_code == 404 and len(calls) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["empty", "failure", "partial", "storage"])
async def test_errors_keep_the_question_and_do_not_feed_incomplete_turns_into_context(fixture, monkeypatch, reason):
    db, user, _, _, calls = fixture
    session = uploaded(user)
    original = endpoint.get_llm_service

    class Broken:
        async def astream(self, messages):
            if reason == "empty":
                yield "  "
            else:
                if reason == "partial":
                    yield "只生成了一部分"
                raise RuntimeError("internal-only")

    with monkeypatch.context() as patch:
        if reason == "storage":
            patch.setattr(endpoint, "_record_answer", lambda *_args: (_ for _ in ()).throw(RuntimeError("internal-only")))
        else:
            patch.setattr(endpoint, "get_llm_service", Broken)
        events = await ask(db, user, session, "失败的问题")
    assert events[-1]["type"] == "error" and "internal-only" not in str(events)
    assert all(event["type"] != "done" for event in events)
    cid = events[-1]["conversation_id"]
    assert db.get(Message, events[-1]["question_id"]).content == "失败的问题"
    if reason == "partial":
        answer = db.get(Message, events[-1]["message_id"])
        assert answer.content == "只生成了一部分" and answer.is_degraded
    else:
        assert events[-1]["message_id"] is None
    assert endpoint.get_llm_service is original
    await ask(db, user, session, "重试", conversation_id=cid)
    assert len(calls[-1]) == 2


def test_blank_question_rejected():
    with pytest.raises(ValueError):
        DocumentChatRequest(session_id="material", question=" \t ")
