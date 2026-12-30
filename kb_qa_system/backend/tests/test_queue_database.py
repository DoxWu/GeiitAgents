"""Opt-in PostgreSQL isolation checks for requests waiting on a model."""

import asyncio
import hashlib
import io
import os
import sys
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI, HTTPException, Request, UploadFile
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker
from test_concurrency_controls import add_document
from test_fair_model_queue import client, wait_for_queue  # noqa: F401
from test_ops import live  # noqa: F401

from app.api.deps import get_current_active_user, get_current_user
from app.core.database import Base, get_db
from app.models.document import Document
from app.models.user import User
from app.services import request_concurrency as queue


def test_two_different_files_cannot_both_replace_one_source(live, monkeypatch, tmp_path):  # noqa: F811
    """Race two upload sessions with different hash locks on a real PostgreSQL row."""
    from app.api.routes import documents
    from app.core.redis import RedisManager
    from app.tasks.document_tasks import process_document_task

    engine = create_engine(make_url(live[0].DATABASE_URL).set(drivername="postgresql+psycopg"))
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    barrier = threading.Barrier(2, timeout=10)
    folder = tmp_path / "uploads"

    def hash_file(path):
        digest = hashlib.sha256(Path(path).read_bytes()).hexdigest()
        barrier.wait()
        return digest

    def submit(index):
        with factory() as db:
            part = UploadFile(io.BytesIO(f"content {index}".encode()), filename=f"new{index}.txt")
            try:
                result = asyncio.run(documents.replace_document(
                    1, part, uuid.uuid4(), "private", db, db.get(User, 1),
                ))
                return result.id
            except HTTPException as error:
                assert error.status_code == 409
                return error.detail["error"]["code"]

    monkeypatch.setattr(documents.settings, "UPLOAD_DIR", str(folder))
    monkeypatch.setattr(documents.document_processor, "compute_file_hash", hash_file)
    monkeypatch.setattr(RedisManager, "acquire_lock", lambda *_a, **_kw: "lease")
    monkeypatch.setattr(RedisManager, "release_lock", lambda *_a: True)
    monkeypatch.setattr(RedisManager, "renew_lock", lambda *_a: True)
    monkeypatch.setattr(process_document_task, "delay", lambda *_a: SimpleNamespace(id="fixture"))
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector")
            Base.metadata.create_all(conn)
        with factory() as db:
            db.add(User(id=1, username="test", email="test@example.test", hashed_password="fixture"))
            db.flush()
            db.add(Document(user_id=1, title="Source", file_name="source.txt", file_path="source.txt",
                            file_type=".txt", file_size=8, status="low_quality"))
            db.commit()
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(submit, [1, 2]))
        assert set(results) == {2, "REPLACEMENT_IN_PROGRESS"}
        with factory() as db:
            assert db.query(Document).filter_by(supersedes_document_id=1).one().id == 2
            assert not db.get(Document, 1).is_deleted
        assert len(list(folder.iterdir())) == 1
    finally:
        engine.dispose()


@pytest.mark.asyncio
async def test_waiting_requests_return_auth_connection(client, live, monkeypatch):  # noqa: F811
    engine = create_engine(
        make_url(live[0].DATABASE_URL).set(drivername="postgresql+psycopg"),
        pool_size=1,
        max_overflow=0,
        pool_timeout=1,
    )
    User.__table__.create(engine)
    with Session(engine) as db:
        for uid in range(1, 6):
            db.add(
                User(
                    id=uid,
                    username=f"user{uid}",
                    email=f"u{uid}@example.invalid",
                    hashed_password="fixture",
                )
            )
        db.commit()

    def session():
        with Session(engine, expire_on_commit=False) as db:
            yield db

    def authenticate(request: Request, db=Depends(get_db)):  # noqa: B008
        return db.get(User, int(request.headers["user"]))

    monkeypatch.setattr(queue.settings, "MODEL_MAX_CONCURRENT_GLOBAL", 1)
    monkeypatch.setattr(queue.settings, "REQUEST_QUEUE_WAIT_SECONDS", 5)
    app = FastAPI()
    app.dependency_overrides[get_current_user] = authenticate
    app.dependency_overrides[get_db] = session

    @app.get("/ask", dependencies=[Depends(queue.chat_request_limit(), scope="request")])
    def ask(user=Depends(get_current_active_user), db=Depends(get_db)):  # noqa: B008
        # The same FastAPI dependencies also need to work after grant.
        return [user.username, db.get(User, user.id).username]

    @app.get("/other")
    def other(user=Depends(get_current_active_user)):  # noqa: B008
        return user.username

    held = await queue.queued_lease("provider", 6, 1, 1)
    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as api:
            async with asyncio.TaskGroup() as tasks:
                waiting = [
                    tasks.create_task(api.get("/ask", headers={"user": str(uid)}))
                    for uid in range(1, 5)
                ]
                await wait_for_queue(client, 4)
                assert engine.pool.checkedout() == 0
                assert (await api.get("/other", headers={"user": "5"})).json() == "user5"
                await held.release()
            assert [task.result().json() for task in waiting] == [
                [f"user{i}"] * 2 for i in range(1, 5)
            ]
        assert engine.pool.checkedout() == 0
    finally:
        await held.release()
        engine.dispose()


@pytest.mark.skipif(not os.getenv("TEST_QUEUE_REDIS_PORT"), reason="requires disposable Redis")
def test_document_worker_allows_idle_borrow_and_counts_retries(live, monkeypatch):  # noqa: F811
    from celery import Celery, current_app
    from celery.contrib.testing.worker import start_worker
    from redis import Redis

    from app.core import redis as storage
    from app.services.document_queue import acquire_document_admission
    from app.tasks import document_tasks

    port = int(os.environ["TEST_QUEUE_REDIS_PORT"])
    prefix = "doc-trial:" + uuid.uuid4().hex + ":"
    url = f"redis://127.0.0.1:{port}/0"
    for key in (
        "CELERY_BROKER_URL",
        "CELERY_BROKER_READ_URL",
        "CELERY_BROKER_WRITE_URL",
        "CELERY_RESULT_BACKEND",
        "TEST_BROKER",
    ):
        monkeypatch.setenv(key, url)
    previous = current_app._get_current_object()
    broker = Celery("trial", broker=url, backend=url, set_as_current=False)
    broker.conf.update(
        task_default_queue="trial",
        worker_prefetch_multiplier=1,
        broker_transport_options={"global_keyprefix": prefix},
        result_backend_transport_options={"global_keyprefix": prefix},
    )
    task = broker.tasks[document_tasks.process_document_task.name]
    assert task.app is broker and task.acks_late
    redis = Redis.from_url(url, decode_responses=True)
    monkeypatch.setattr(storage, "redis_client", redis)
    monkeypatch.setattr(storage.RedisManager, "make_key", staticmethod(lambda name: prefix + name))
    engine = create_engine(make_url(live[0].DATABASE_URL).set(drivername="postgresql+psycopg"))
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    monkeypatch.setattr(document_tasks, "SessionLocal", factory)
    monkeypatch.setattr(document_tasks.settings, "DOCUMENT_MAX_OUTSTANDING_PER_USER", 2)
    monkeypatch.setattr(document_tasks.settings, "DOCUMENT_MAX_OUTSTANDING_GLOBAL", 4)
    started = [threading.Event(), threading.Event()]
    release = [threading.Event(), threading.Event()]
    retrying = threading.Event()
    order = []

    def process(document_id, **_kwargs):
        order.append(document_id)
        if document_id in (1, 2):
            started[document_id - 1].set()
            assert release[document_id - 1].wait(10)
        if document_id == 3 and order.count(3) == 1:
            raise RuntimeError("synthetic transient failure")
        return SimpleNamespace(
            processing_step="completed",
            processing_progress=100,
            quality_score=100,
            chunks=[SimpleNamespace(token_count=1)],
            to_chunk_dicts=lambda: [{"content": "fixture"}],
            pages=[],
            tables=[],
            images=[],
            quality_issues=[],
            total_duration_ms=1,
            cleaned_text="fixture",
        )

    def backoff(**_kwargs):
        retrying.set()
        return 1

    monkeypatch.setattr(document_tasks, "get_exponential_backoff_interval", backoff)
    pipeline = SimpleNamespace(compute_file_hash=lambda _: None, process=process)
    vector_store = SimpleNamespace(delete_document_chunks=lambda _: None, add_chunks=lambda chunks, **_: len(chunks))
    monkeypatch.setitem(
        sys.modules, "app.services.vector_store", SimpleNamespace(get_vector_store=lambda: vector_store)
    )
    monkeypatch.setitem(
        sys.modules,
        "app.services.document_pipeline.pipeline",
        SimpleNamespace(get_document_pipeline=lambda: pipeline),
    )

    def submit(uid):
        with factory() as db:
            admission = acquire_document_admission(db, uid)
            try:
                row = add_document(db, uid)
            finally:
                admission.release()
        return task.delay(row.id)

    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS vector")
            Base.metadata.create_all(conn)
        with factory() as db:
            for uid in (1, 2):
                db.add(
                    User(
                        id=uid,
                        username=f"user{uid}",
                        email=f"u{uid}@example.invalid",
                        hashed_password="fixture",
                    )
                )
            db.commit()
        with start_worker(
            broker, concurrency=2, pool="threads", perform_ping_check=False, loglevel="ERROR"
        ):
            try:
                jobs = [submit(1), submit(1)]
                assert all(event.wait(5) for event in started)
                assert redis.hlen(prefix + "unacked") == 2
                with pytest.raises(HTTPException) as full:
                    submit(1)
                assert full.value.status_code == 429
                jobs += [submit(2), submit(2)]
                release[0].set()
                assert retrying.wait(5)
                with factory() as db:
                    row = db.get(Document, 3)
                    assert (row.status, row.processing_step) == ("processing", "queued")
                assert jobs[3].get(timeout=5)["status"] == "completed"
                assert not release[1].is_set()
                assert jobs[2].get(timeout=5)["status"] == "completed"
                assert order[2:] == [3, 4, 3]
            finally:
                for event in release:
                    event.set()
            assert all(job.get(timeout=5)["status"] == "completed" for job in jobs)
            # A result is published before the late broker ACK. Do not stop
            # the worker while deliveries could still be returned to Redis.
            deadline = time.monotonic() + 5
            while redis.hlen(prefix + "unacked"):
                assert time.monotonic() < deadline
                time.sleep(0.025)
            assert not redis.llen(prefix + "trial")
        with factory() as db:
            assert db.query(Document).filter_by(status="completed").count() == 4
    finally:
        broker.close()
        previous.set_current()
        previous.set_default()
        engine.dispose()
        keys = list(redis.scan_iter(match=prefix + "*"))
        if keys:
            redis.delete(*keys)
        redis.close()
