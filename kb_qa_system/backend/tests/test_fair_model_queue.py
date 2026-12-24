"""Exercise the real Lua with fakeredis[lua] or an isolated Redis test endpoint."""

import asyncio
import os
import uuid
from types import SimpleNamespace

import pytest
from fastapi import Request

from app.services import request_concurrency as queue


@pytest.fixture
async def client(monkeypatch):
    port = os.getenv("TEST_QUEUE_REDIS_PORT")
    if port:
        from redis.asyncio import Redis

        redis = Redis(host="127.0.0.1", port=int(port))
    else:
        redis = pytest.importorskip("fakeredis.aioredis").FakeRedis()
        pytest.importorskip("lupa")
    prefix = "test-fair:" + uuid.uuid4().hex + ":"
    monkeypatch.setattr(queue.RedisManager, "make_key", staticmethod(lambda key: prefix + key))
    monkeypatch.setattr(queue, "async_redis_client", redis)
    monkeypatch.setattr(queue.settings, "REQUEST_QUEUE_WAIT_SECONDS", 2)
    monkeypatch.setattr(queue.settings, "REQUEST_BORROW_IDLE_SLOTS", True)
    try:
        yield redis
    finally:
        keys = [key async for key in redis.scan_iter(match=prefix + "*")]
        if keys:
            await redis.delete(*keys)
        await redis.aclose()


async def wait_for_queue(client, count):
    key = queue.RedisManager.make_key("concurrency:provider:waiting")
    async with asyncio.timeout(1.5):
        while await client.zcard(key) != count:
            await asyncio.sleep(0.005)


@pytest.mark.asyncio
@pytest.mark.parametrize("aged", [False, True])
async def test_interaction_priority_is_per_user_and_expires(client, aged):
    holder = await queue.queued_lease("provider", 1, 1, 1)
    trace = uuid.uuid4().hex
    async with asyncio.TaskGroup() as tasks:
        peer = tasks.create_task(queue.queued_lease("provider", 2, 1, 1, background=True))
        await wait_for_queue(client, 1)
        bg = tasks.create_task(queue.queued_lease(
            "provider", 1, 1, 1, background=True, request_id=trace
        ))
        await wait_for_queue(client, 2)
        assert await queue.request_phase(1, trace, "provider") == "queued"
        assert await queue.request_phase(2, trace, "provider") == "unknown"
        assert await queue.request_phase(1, trace, "image") == "unknown"
        if aged:
            key = queue.RedisManager.make_key("concurrency:provider:waiting")
            await client.zincrby(key, -1_000_000, (await client.zrange(key, 1, 1))[0])
        ui = tasks.create_task(queue.queued_lease("provider", 1, 1, 1, chat=True))
        await wait_for_queue(client, 3)
        await holder.release()
        first = await peer
        assert first and not ui.done() and not bg.done()
        await first.release()
        preferred, other = (bg, ui) if aged else (ui, bg)
        lease = await preferred
        assert lease and not other.done()
        assert await queue.request_phase(1, trace, "provider") == ("executing" if aged else "queued")
        await lease.release()
        await (await other).release()
    assert await queue.request_phase(1, trace, "provider") == "unknown"


@pytest.mark.asyncio
@pytest.mark.parametrize("idle,total,code", [(0.04, 1, "idle_timeout"), (1, 0.04, "execution_timeout")])
async def test_stalled_stream_closes_once_without_replaying(idle, total, code):
    from app.api.routes.private_models import completion_events

    calls = []

    async def stream():
        calls.append("submitted")
        try:
            yield "partial"
            while True:
                await asyncio.sleep(0.005)
                yield ""
        finally:
            calls.append("closed")

    events = [event async for event in completion_events(stream(), {}, "test", idle=idle, maximum=total)]
    assert len(events) == 2 and "partial" in events[0] and code in events[1]
    assert calls == ["submitted", "closed"]


@pytest.mark.asyncio
async def test_workbench_trace_tracks_only_own_request_and_is_not_a_lease(client, monkeypatch):
    import httpx
    from fastapi import FastAPI

    from app.api.deps import get_current_active_user
    from app.api.routes import private_models

    app = FastAPI()
    app.include_router(private_models.router)
    monkeypatch.setattr(queue.settings, "ENABLE_RATE_LIMIT", False)
    submitted, finish = asyncio.Event(), asyncio.Event()
    trace = uuid.uuid4().hex

    async def user(request: Request):
        return SimpleNamespace(id=int(request.headers.get("user", 1)), is_active=True, is_superuser=True)

    async def complete(_request):
        submitted.set()
        await finish.wait()
        return {"model": "fixture", "content": "ok"}

    app.dependency_overrides[get_current_active_user] = user
    monkeypatch.setattr(private_models, "complete_account", complete)
    total = queue.settings.MODEL_MAX_CONCURRENT_GLOBAL
    holders = [await queue.queued_lease("provider", 5, 1, total) for _ in range(total)]
    endpoint = "/private-models/requests/" + trace
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as api:
        async with asyncio.TaskGroup() as tasks:
            task = tasks.create_task(api.post(
                "/private-models/account/complete?background=1",
                headers={"X-Request-ID": trace},
                json={"messages": [{"role": "user", "content": "hello"}]},
            ))
            await wait_for_queue(client, 1)
            entries = await client.zrange(queue.RedisManager.make_key("concurrency:provider:waiting"), 0, -1)
            assert entries[0].startswith(b"1:model:bg:")
            assert (await api.get(endpoint)).json() == {"phase": "queued"}
            assert (await api.get(endpoint, headers={"user": "2"})).json() == {"phase": "unknown"}
            for holder in holders:
                await holder.release()
            await asyncio.wait_for(submitted.wait(), 2)
            response = await api.get(endpoint)
            assert response.json() == {"phase": "executing"}
            assert response.headers["cache-control"] == "no-store"
            finish.set()
        assert task.result().status_code == 200
        assert (await api.get(endpoint)).json() == {"phase": "unknown"}


@pytest.mark.asyncio
async def test_new_arrivals_do_not_cut_a_returning_user(client):
    async def request(uid):
        return await queue.queued_lease("provider", uid, 1, 1)

    # An old grant must not demote this user behind every brand new user.
    previous = await request(1)
    await previous.release()
    holder = await request(2)
    async with asyncio.TaskGroup() as tasks:
        earlier = tasks.create_task(request(1))
        await wait_for_queue(client, 1)
        later = tasks.create_task(request(3))
        await wait_for_queue(client, 2)
        await holder.release()
        done, _ = await asyncio.wait([earlier, later], return_when=asyncio.FIRST_COMPLETED)
        assert done == {earlier}
        await earlier.result().release()
    await later.result().release()


@pytest.mark.asyncio
async def test_single_slot_owner_cannot_immediately_refill_ahead_of_waiting_peer(client):
    async def request(uid):
        return await queue.queued_lease("provider", uid, 1, 1)

    holder = await request(1)
    async with asyncio.TaskGroup() as tasks:
        backlog = tasks.create_task(request(1))
        await wait_for_queue(client, 1)
        peer = tasks.create_task(request(2))
        await wait_for_queue(client, 2)
        await holder.release()
        accepted = await peer
        assert accepted and not backlog.done()
        await accepted.release()
    await backlog.result().release()


@pytest.mark.asyncio
async def test_chat_and_provider_are_granted_together_without_blocking_plain_requests(
    client, monkeypatch
):
    monkeypatch.setattr(queue.settings, "CHAT_MAX_CONCURRENT_GLOBAL", 1)

    async def request(uid, chat=False):
        return await queue.queued_lease("provider", uid, 1, 2, chat=chat)

    first, second = await request(1), await request(1)
    async with asyncio.TaskGroup() as tasks:
        chat = tasks.create_task(request(2, chat=True))
        await wait_for_queue(client, 1)
        key = queue.RedisManager.make_key("concurrency:chat:global:0")
        assert not await client.exists(key)
        await first.release()
        lease = await chat
        assert lease and len(lease.keys) == 4 and await lease.renew()
        assert await client.exists(key)
        blocked = tasks.create_task(request(3, chat=True))
        await wait_for_queue(client, 1)
        await second.release()
        plain = await request(3)
        assert plain and not blocked.done()
        await lease.release()
        await plain.release()
    await blocked.result().release()
    assert not await client.exists(key)


@pytest.mark.asyncio
async def test_cancelled_reply_after_grant_releases_both_budgets(client, monkeypatch):
    register = client.register_script

    def lose_response(script):
        async def send(**kwargs):
            selected = await register(script)(**kwargs)
            assert len(selected) == 4
            raise asyncio.CancelledError

        return send

    with monkeypatch.context() as patch:
        patch.setattr(client, "register_script", lose_response)
        with pytest.raises(asyncio.CancelledError):
            await queue.queued_lease("provider", 1, 1, 1, chat=True)
    keys = [
        key async for key in client.scan_iter(match=queue.RedisManager.make_key("concurrency:*"))
    ]
    assert all(key.endswith(b":served") for key in keys)


@pytest.mark.asyncio
async def test_no_wait_chat_obeys_both_budgets_and_leaves_no_queue(client, monkeypatch):
    monkeypatch.setattr(queue.settings, "REQUEST_QUEUE_WAIT_SECONDS", 0)
    monkeypatch.setattr(queue.settings, "CHAT_MAX_CONCURRENT_GLOBAL", 1)
    first = await queue.queued_lease("provider", 1, 1, 2, chat=True)
    assert first and not await queue.queued_lease("provider", 2, 1, 2, chat=True)
    assert not await client.zcard(queue.RedisManager.make_key("concurrency:provider:waiting"))
    second = await queue.queued_lease("provider", 2, 1, 2)
    assert second
    await first.release()
    await second.release()


@pytest.mark.asyncio
async def test_vanished_head_does_not_block_a_healthy_waiter(client):
    waiting = queue.RedisManager.make_key("concurrency:provider:waiting")
    expiry = queue.RedisManager.make_key("concurrency:provider:expiry")
    seconds, micros = await client.time()
    now = seconds * 1_000_000 + micros
    await client.zadd(waiting, {"1:model:gone": now - 3_000_000})
    await client.zadd(expiry, {"1:model:gone": now - 1_000_000})
    lease = await queue.queued_lease("provider", 2, 1, 1)
    assert lease and not await client.zcard(waiting) and not await client.zcard(expiry)
    await lease.release()


@pytest.mark.skipif(not os.getenv("TEST_QUEUE_REDIS_PORT"), reason="requires disposable Redis")
@pytest.mark.asyncio
async def test_full_queue_and_mass_cancellation_use_bounded_application_pool(client, monkeypatch):
    from redis.asyncio import Redis

    from app.core.redis import create_async_pool

    port = int(os.environ["TEST_QUEUE_REDIS_PORT"])
    pool = create_async_pool(f"redis://127.0.0.1:{port}/0")
    redis = Redis(connection_pool=pool)
    monkeypatch.setattr(queue, "async_redis_client", redis)
    monkeypatch.setattr(queue.settings, "REQUEST_QUEUE_WAIT_SECONDS", 8)
    held = [await queue.queued_lease("provider", 1, 2, 8) for _ in range(8)]
    assert all(held)
    jobs = [asyncio.create_task(queue.queued_lease("provider", uid, 2, 8)) for uid in range(2, 131)]
    try:
        done, pending = await asyncio.wait(jobs, timeout=4, return_when=asyncio.FIRST_COMPLETED)
        assert len(done) == 1 and next(iter(done)).result() is None
        assert len(pending) == 128
        await wait_for_queue(client, 128)
    finally:
        for job in jobs:
            job.cancel()
        results = await asyncio.gather(*jobs, return_exceptions=True)
        for lease in held:
            await lease.release()
        await redis.aclose(close_connection_pool=True)
    assert sum(isinstance(r, asyncio.CancelledError) for r in results) == 128
    keys = [
        key async for key in client.scan_iter(match=queue.RedisManager.make_key("concurrency:*"))
    ]
    assert all(key.endswith(b":served") for key in keys)


@pytest.mark.asyncio
async def test_idle_borrow_and_next_free_slot_goes_to_other_user(client):
    async def request(uid):
        return await queue.queued_lease("provider", uid, 1, 2)

    first, borrowed = await request(1), await request(1)
    assert first and borrowed and await first.renew()
    third = asyncio.create_task(request(1))
    other = asyncio.create_task(request(2))
    key = queue.RedisManager.make_key("concurrency:provider:waiting")
    for _ in range(50):
        if await client.zcard(key) == 2:
            break
        await asyncio.sleep(0.01)
    assert await client.zcard(key) == 2
    await first.release()
    accepted = await asyncio.wait_for(other, 1.5)
    assert accepted and not third.done()
    third.cancel()
    with pytest.raises(asyncio.CancelledError):
        await third
    assert not await client.zcard(key)
    await accepted.release()
    await borrowed.release()


@pytest.mark.asyncio
async def test_paid_image_limit_remains_hard_and_expiry_leaves_no_waiter(client, monkeypatch):
    first = await queue.queued_lease("image", 1, 1, 2)
    monkeypatch.setattr(queue.settings, "REQUEST_QUEUE_WAIT_SECONDS", 0.2)
    assert await queue.queued_lease("image", 1, 1, 2) is None
    assert not await client.zcard(queue.RedisManager.make_key("concurrency:image:waiting"))
    second = await queue.queued_lease("image", 2, 1, 2)
    assert first and second
    await first.release()
    await second.release()
