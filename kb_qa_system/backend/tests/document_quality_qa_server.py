"""Isolated loopback fixture for scripts/verify-document-quality.mjs."""
import hashlib
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.api.deps import get_current_active_user, get_current_regular_user, get_current_superuser
from app.api.routes import capabilities, documents, organizations
from app.core import celery_app
from app.core.config import settings
from app.core.database import Base, get_db
from app.core.redis import RedisManager
from app.models import Document, DocumentChunk, User
from app.models.organization import Organization, OrganizationMembership
from app.tasks import document_tasks

root = Path(os.environ["QUALITY_QA_DIR"]).resolve(strict=True)
if not root.name.startswith("geiit-doc-quality-") or any(root.iterdir()):
    raise ValueError("Expected a fresh QA directory")
settings.UPLOAD_DIR = str(root)
engine = create_engine("sqlite:///" + (root / "qa.sqlite").as_posix(), connect_args={"check_same_thread": False})
Base.metadata.create_all(engine)
factory = sessionmaker(bind=engine, expire_on_commit=False)
source = root / "report.txt"
source.write_text("synthetic source", encoding="utf-8")
with factory() as db:
    for key in (1, 2, 3):
        db.add(User(id=key, username=f"user{key}", email=f"user{key}@example.test",
                    hashed_password="fixture", is_active=True, user_type="regular"))
    db.add(Organization(id=1, name="示例组织", slug="alpha", created_by=1))
    db.flush()
    for key in (1, 2, 3):
        db.add(OrganizationMembership(organization_id=1, user_id=key,
                                      role="org_admin" if key == 3 else "member", status="active"))
    db.add(Document(id=1, user_id=1, visibility="organization", organization_id=1, title="原始标题",
                    file_name=source.name, file_type=".txt", file_size=source.stat().st_size,
                    file_path=str(source), file_hash=hashlib.sha256(source.read_bytes()).hexdigest(),
                    status="low_quality", content="摘录：合成材料缺少正文", quality_score=20,
                    quality_issues=["缺少正文"], processing_progress=100, chunk_count=0))
    if os.getenv("SCOPES_QA") == "1":
        db.add(User(id=4, username="siteadmin", email="siteadmin@example.test", hashed_password="fixture",
                    is_superuser=True, is_active=True, user_type="regular"))
        db.add(Organization(id=2, name="第二组织", slug="beta", created_by=1))
        db.flush()
        for key in (1, 2, 3):
            db.add(OrganizationMembership(organization_id=2, user_id=key,
                                          role="org_admin" if key == 3 else "member", status="active"))
        for oid in (1, 2):
            for index in range(1, 102):
                db.add(Document(id=oid * 1000 + index, user_id=1, visibility="organization", organization_id=oid,
                                title="年度资料 " + str(index).zfill(3), file_name="report-" + str(index).zfill(3) + ".txt",
                                file_type=".txt", file_size=16, file_path=str(source), status="completed",
                                content="Synthetic shared file", quality_score=99, processing_progress=100, chunk_count=oid))
    db.commit()


def database():
    with factory() as db:
        yield db


def auth(request: Request):
    user_id = {"member": 2, "manager": 3, "siteadmin": 4}.get(request.headers.get("x-qa-user"))
    if not user_id:
        raise HTTPException(403)
    with factory() as db:
        return db.get(User, user_id)


def admin(request: Request):
    account = auth(request)
    if not account or not account.is_superuser:
        raise HTTPException(403)
    return account


# Exercise the real worker and version switch with synthetic parsing/embedding.
def parse(file_path, **_kwargs):
    content = Path(file_path).read_text(encoding="utf-8")
    valid = content.startswith("approved")
    return SimpleNamespace(
        processing_step="completed", processing_progress=100, quality_score=98,
        chunks=[SimpleNamespace(token_count=4)] if valid else [], to_chunk_dicts=lambda: [{"content": content}],
        pages=[], tables=[], images=[], quality_issues=[], total_duration_ms=1, cleaned_text=content,
    )


def insert(chunks, document_id):
    with factory() as db:
        db.add(DocumentChunk(document_id=document_id, content=chunks[0]["content"], chunk_index=0))
        db.commit()
    return len(chunks)


documents.document_processor.compute_file_hash = lambda file_path: hashlib.sha256(Path(file_path).read_bytes()).hexdigest()
RedisManager.increment = lambda *_a, **_kw: 1
RedisManager.acquire_lock = lambda *_a, **_kw: "fixture-lock"
RedisManager.renew_lock = lambda *_a, **_kw: True
RedisManager.release_lock = lambda *_a, **_kw: True
celery_app.get_task_status = lambda task_id: {"task_id": task_id, "status": "STARTED"}
document_tasks.SessionLocal = factory
document_tasks.process_document_task.delay = lambda *_: SimpleNamespace(id=uuid4().hex)
pipeline = SimpleNamespace(compute_file_hash=lambda _: None, process=parse)
sys.modules["app.services.document_pipeline.pipeline"] = SimpleNamespace(get_document_pipeline=lambda: pipeline)
store = SimpleNamespace(delete_document_chunks=lambda _: None, add_chunks=insert)
sys.modules["app.services.vector_store"] = SimpleNamespace(get_vector_store=lambda: store)
app = FastAPI()
app.include_router(documents.router, prefix="/api/v1")
app.include_router(organizations.router, prefix="/api/v1")
app.include_router(capabilities.router, prefix="/api/v1")
app.dependency_overrides[get_db] = database
app.dependency_overrides[get_current_active_user] = auth
app.dependency_overrides[get_current_regular_user] = auth
app.dependency_overrides[get_current_superuser] = admin


if os.getenv("READING_QA") == "1":
    from app.api.routes import chat, document_chat
    from app.core import database as database_module
    from app.core.redis import redis_client
    from app.models.conversation import Conversation, Message

    if settings.REDIS_URL != "redis://127.0.0.1:" + os.environ["READING_QA_REDIS_PORT"] + "/15":
        raise ValueError("A disposable local Redis instance is required")
    redis_client.ping()
    database_module.SessionLocal = factory
    app.include_router(document_chat.router, prefix="/api/v1")
    app.include_router(chat.router, prefix="/api/v1")
    settings.ENABLE_HISTORY_SUMMARY = False
    seen = []
    general = []
    with factory() as db:
        for number in range(25):
            db.add(Conversation(user_id=2, title=f"旧资料 {number:02}"))
        middle = "海松计划验收码 QA-BIRCH-771"
        text = "".join(f"普通条款第 {i} 章的材料和正文。\n" for i in range(13000))
        text = "CHECK_HEAD " + text[:90321] + middle + text[90321:] + " CHECK_TAIL"
        db.add(Document(id=2, user_id=1, visibility="organization", organization_id=1, title="长文检索资料",
                        file_name="reading.txt", file_type=".txt", file_size=len(text.encode()),
                        file_path=str(source), status="completed", content=text, quality_score=98,
                        processing_progress=100, chunk_count=1))
        db.commit()

    class SyntheticReader:
        async def astream(self, messages):
            prompt = messages[-1].content
            seen.append({"length": len(prompt), "history": len(messages) - 2, "tail": "CHECK_TAIL" in prompt,
                         "middle": "QA-BIRCH-771" in prompt, "head": "CHECK_HEAD" in prompt,
                         "upload": "UPLOAD_END_400" in prompt})
            yield "合成回复"
            yield str(len(seen))

    document_chat.get_llm_service = SyntheticReader

    class SyntheticRag:
        async def ask_stream(self, question, conversation_history, **kwargs):
            general.append({"question": question, "history": len(conversation_history)})
            yield {"type": "sources", "content": []}
            if len(general) == 2:
                yield {"type": "chunk", "content": "只生成一半的内容"}
                raise RuntimeError("synthetic interruption")
            text = "普通回答" + str(len(general))
            yield {"type": "chunk", "content": text}
            yield {"type": "done", "content": text}

    sys.modules["app.services.rag_chain"] = SimpleNamespace(get_rag_chain=SyntheticRag)
    sys.modules["app.services.intent_service"] = SimpleNamespace(
        intent_service=SimpleNamespace(detect_intent_switch=lambda *_: SimpleNamespace(switched=False))
    )

    @app.get("/__qa__/reading")
    def reading_state(session: str):
        key = "doc_chat:" + session
        stored = RedisManager.get(key) or {}
        with factory() as db:
            return {"calls": seen, "messages": db.query(Message).count(), "general": general,
                    "ttl": redis_client.ttl(RedisManager.make_key(key)),
                    "compressed": "compressed_text" in stored,
                    "pointer": "text_digest" in stored and "text" not in stored and "compressed_text" not in stored}

    @app.post("/__qa__/remove-reader")
    def remove_reader(restore: bool = False):
        with factory() as db:
            member = db.query(OrganizationMembership).filter_by(user_id=2, organization_id=1).one()
            member.status = "active" if restore else "removed"
            db.commit()
        return {"ok": True}


@app.get("/healthz")
def health():
    return {"fixture": "quality"}


@app.post("/__qa__/finish")
def finish():
    with factory() as db:
        row = db.query(Document).filter_by(is_deleted=False, supersedes_document_id=1).one()
        assert row.user_id == 1 and row.organization_id == 1 and row.title == "原始标题"
        result = document_tasks.process_document_task.apply(args=(row.id,), task_id=row.task_id, throw=True)
        db.expire_all()
        original = db.get(Document, 1)
        return {"status": result.result["status"], "source_retired": original.is_deleted,
                "request_open": bool(original.quality_requested_at), "count": db.query(DocumentChunk).count()}


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ["QUALITY_QA_PORT"]), log_level="error")
