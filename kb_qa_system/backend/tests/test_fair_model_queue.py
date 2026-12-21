"""Exercise the real Lua with fakeredis[lua] or an isolated Redis test endpoint."""
import asyncio
import os
import uuid

import pytest

from app.services import request_concurrency as queue


@pytest.fixture
async def client(monkeypatch):
    port = os.getenv('TEST_QUEUE_REDIS_PORT')
    if port:
        from redis.asyncio import Redis
        redis = Redis(host='127.0.0.1', port=int(port))
    else:
        redis = pytest.importorskip('fakeredis.aioredis').FakeRedis()
        pytest.importorskip('lupa')
    prefix = 'test-fair:' + uuid.uuid4().hex + ':'
    monkeypatch.setattr(queue.RedisManager, 'make_key', staticmethod(lambda key: prefix + key))
    monkeypatch.setattr(queue, 'async_redis_client', redis)
    monkeypatch.setattr(queue.settings, 'REQUEST_QUEUE_WAIT_SECONDS', 2)
    monkeypatch.setattr(queue.settings, 'REQUEST_BORROW_IDLE_SLOTS', True)
    try:
        yield redis
    finally:
        keys = [key async for key in redis.scan_iter(match=prefix + '*')]
        if keys:
            await redis.delete(*keys)
        await redis.aclose()


@pytest.mark.asyncio
async def test_idle_borrow_and_next_free_slot_goes_to_other_user(client):
    async def request(uid):
        return await queue.queued_lease('provider', uid, 1, 2)
    first, borrowed = await request(1), await request(1)
    assert first and borrowed and await first.renew()
    third = asyncio.create_task(request(1))
    other = asyncio.create_task(request(2))
    key = queue.RedisManager.make_key('concurrency:provider:waiting')
    for _ in range(50):
        if await client.zcard(key) == 2:
            break
        await asyncio.sleep(.01)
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
    first = await queue.queued_lease('image', 1, 1, 2)
    monkeypatch.setattr(queue.settings, 'REQUEST_QUEUE_WAIT_SECONDS', .2)
    assert await queue.queued_lease('image', 1, 1, 2) is None
    assert not await client.zcard(queue.RedisManager.make_key('concurrency:image:waiting'))
    second = await queue.queued_lease('image', 2, 1, 2)
    assert first and second
    await first.release()
    await second.release()
