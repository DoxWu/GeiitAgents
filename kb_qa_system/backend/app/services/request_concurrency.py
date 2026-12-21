"""Distributed in-flight limits for model-backed requests."""

from __future__ import annotations

import asyncio
import logging
import uuid
from contextlib import suppress
from dataclasses import dataclass

from fastapi import Depends, HTTPException

from app.core.config import settings
from app.core.redis import RedisManager, async_redis_client

logger = logging.getLogger(__name__)

_ACQUIRE_SCRIPT = """
local user_limit = tonumber(ARGV[1])
local global_limit = tonumber(ARGV[2])
local token = ARGV[3]
local ttl = tonumber(ARGV[4])
local user_slot = 0
local global_slot = 0
for i = 1, user_limit do
    if redis.call('EXISTS', KEYS[i]) == 0 then
        user_slot = i
        break
    end
end
for i = 1, global_limit do
    local index = user_limit + i
    if redis.call('EXISTS', KEYS[index]) == 0 then
        global_slot = index
        break
    end
end
if user_slot == 0 or global_slot == 0 then
    return nil
end
redis.call('SET', KEYS[user_slot], token, 'EX', ttl)
redis.call('SET', KEYS[global_slot], token, 'EX', ttl)
return {user_slot, global_slot}
"""


# Queue members are user_id:random_token. Use Redis time across API replicas.
# Only the first waiting request of each user competes; prefer users with no
# active lease, then rotate by last service, then FIFO. No request bodies stored.
_FAIR_ACQUIRE = """
local cap, total, token, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])
local uid, borrow = ARGV[5], ARGV[6] == '1'
local queue, served = KEYS[#KEYS-1], KEYS[#KEYS]
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
redis.call('ZREMRANGEBYSCORE', queue, '-inf', now - tonumber(ARGV[7]))
redis.call('ZREMRANGEBYSCORE', served, '-inf', now - 120000000)
local waiting = redis.call('ZRANGE', queue, 0, -1)
local owned = 0
for _, entry in ipairs(waiting) do
    if string.match(entry, '^([^:]+):') == uid then owned = owned + 1 end
end
if not redis.call('ZSCORE', queue, token) then
    if owned >= 8 or #waiting >= 128 then return {-1} end
    redis.call('ZADD', queue, now, token)
    table.insert(waiting, token)
    redis.call('EXPIRE', queue, 90)
end
local active, free = {}, nil
for slot = 1, total do
    local lease = redis.call('GET', KEYS[total + slot])
    if not lease then free = free or slot
    else
        local owner = string.match(lease, '^([^:]+):')
        if owner then active[owner] = (active[owner] or 0) + 1 end
    end
end
if not free then return nil end
local best, load, recent = nil, nil, nil
local checked = {}
for _, entry in ipairs(waiting) do
    local user = string.match(entry, '^([^:]+):')
    local count = active[user] or 0
    if not checked[user] and (count < cap or borrow) then
        checked[user] = true
        local last = tonumber(redis.call('ZSCORE', served, user) or 0)
        if not best or count < load or (count == load and last < recent) then
            best, load, recent = entry, count, last
        end
    end
end
if best ~= token then return nil end
for slot = 1, (borrow and total or math.min(cap, total)) do
    if redis.call('EXISTS', KEYS[slot]) == 0 then
        redis.call('SET', KEYS[slot], token, 'EX', ttl)
        redis.call('SET', KEYS[total + free], token, 'EX', ttl)
        redis.call('ZREM', queue, token)
        redis.call('ZADD', served, now, uid)
        redis.call('EXPIRE', served, 125)
        return {slot, total + free}
    end
end
return nil
"""

_RENEW_SCRIPT = """
local renewed = 0
for i = 1, #KEYS do
    if redis.call('GET', KEYS[i]) == ARGV[1] then
        redis.call('EXPIRE', KEYS[i], tonumber(ARGV[2]))
        renewed = renewed + 1
    end
end
return renewed
"""

_RELEASE_SCRIPT = """
local released = 0
for i = 1, #KEYS do
    if redis.call('GET', KEYS[i]) == ARGV[1] then
        redis.call('DEL', KEYS[i])
        released = released + 1
    end
end
return released
"""


@dataclass(frozen=True)
class ConcurrencyLease:
    keys: tuple[str, str]
    token: str
    ttl_seconds: int

    async def renew(self) -> bool:
        renewed = await async_redis_client.eval(
            _RENEW_SCRIPT, len(self.keys), *self.keys, self.token, self.ttl_seconds
        )
        return renewed == len(self.keys)

    async def release(self) -> None:
        try:
            await async_redis_client.eval(_RELEASE_SCRIPT, len(self.keys), *self.keys, self.token)
        except Exception:
            logger.exception("Unable to release request concurrency lease")

    async def heartbeat(self, owner: asyncio.Task) -> None:
        interval = max(1, self.ttl_seconds // 3)
        loop = asyncio.get_running_loop()
        last_success = loop.time()
        while True:
            await asyncio.sleep(interval)
            try:
                renewed = await self.renew()
            except Exception:
                logger.exception("Unable to renew request concurrency lease")
                if loop.time() - last_success >= self.ttl_seconds / 2:
                    logger.error("Request concurrency lease cannot be renewed; cancelling request")
                    owner.cancel()
                    return
                continue
            if not renewed:
                logger.error("Request concurrency lease expired before renewal; cancelling request")
                owner.cancel()
                return
            last_success = loop.time()


async def acquire_lease(
    action: str, user_id: int, per_user: int, global_limit: int
) -> ConcurrencyLease | None:
    if per_user < 1 or global_limit < 1:
        raise ValueError("Concurrency limits must be positive")
    ttl = max(30, int(settings.REQUEST_CONCURRENCY_LEASE_SECONDS))
    user_keys = [f"concurrency:{action}:user:{user_id}:{slot}" for slot in range(per_user)]
    global_keys = [f"concurrency:{action}:global:{slot}" for slot in range(global_limit)]
    keys = [RedisManager.make_key(key) for key in user_keys + global_keys]
    token = uuid.uuid4().hex
    selected = await async_redis_client.eval(
        _ACQUIRE_SCRIPT, len(keys), *keys, per_user, global_limit, token, ttl
    )
    if not selected:
        return None
    user_slot, global_slot = (int(value) - 1 for value in selected)
    return ConcurrencyLease((keys[user_slot], keys[global_slot]), token, ttl)



async def queued_lease(action: str, user_id: int, per_user: int, global_limit: int) -> ConcurrencyLease | None:
    wait = min(float(settings.REQUEST_QUEUE_WAIT_SECONDS), 60.0)
    if wait <= 0:
        return await acquire_lease(action, user_id, per_user, global_limit)
    if per_user < 1 or global_limit < 1:
        raise ValueError("Concurrency limits must be positive")
    ttl = max(30, int(settings.REQUEST_CONCURRENCY_LEASE_SECONDS))
    borrowing = settings.REQUEST_BORROW_IDLE_SLOTS and action in {"provider", "chat"}
    prefix = f"concurrency:{action}"
    names = ([f"{prefix}:user:{user_id}:{i}" for i in range(global_limit)]
             + [f"{prefix}:global:{i}" for i in range(global_limit)]
             + [f"{prefix}:waiting", f"{prefix}:served"])
    keys = [RedisManager.make_key(name) for name in names]
    token = f"{user_id}:{uuid.uuid4().hex}"
    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait
    selected = None
    try:
        while loop.time() < deadline:
            selected = await async_redis_client.eval(
                _FAIR_ACQUIRE, len(keys), *keys, per_user, global_limit, token, ttl,
                str(user_id), int(borrowing), int(wait * 1_000_000),
            )
            if selected:
                if selected[0] == -1:
                    return None
                first, second = selected
                return ConcurrencyLease((keys[first - 1], keys[second - 1]), token, ttl)
            await asyncio.sleep(min(.15, max(0, deadline - loop.time())))
        return None
    finally:
        if not selected:
            # An aborted RPC might have acquired a lease before the response
            # reached the caller. Remove only slots still owned by our token.
            try:
                await async_redis_client.zrem(keys[-2], token)
                await async_redis_client.eval(_RELEASE_SCRIPT, len(keys) - 2, *keys[:-2], token)
            except Exception:
                logger.warning("Could not withdraw request; Redis expiry will clean up")


def concurrency_limit(action: str, *, per_user: int, global_limit: int, queue: bool = False):
    """FastAPI dependency that holds a distributed lease through streaming responses."""
    from app.api.deps import get_current_active_user

    async def _hold(user=Depends(get_current_active_user)):  # noqa: B008 - FastAPI dependency injection
        try:
            acquire = queued_lease if queue else acquire_lease
            lease = await acquire(action, user.id, per_user, global_limit)
        except Exception:
            logger.exception("Request concurrency service unavailable")
            raise HTTPException(
                503, "并发控制服务暂不可用，请稍后重试。", headers={"Retry-After": "5"}
            ) from None
        if lease is None:
            raise HTTPException(
                429,
                "当前请求较多，请等待已有任务完成后重试。",
                headers={"Retry-After": "5"},
            )

        owner = asyncio.current_task()
        heartbeat = asyncio.create_task(lease.heartbeat(owner))
        try:
            yield
        finally:
            heartbeat.cancel()
            with suppress(asyncio.CancelledError):
                await heartbeat
            await lease.release()

    return _hold
