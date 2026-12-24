"""Distributed in-flight limits for model-backed requests."""

from __future__ import annotations

import asyncio
import logging
import re
import uuid
from contextlib import suppress
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request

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


# One queue for all provider requests. Chat entries also need a chat slot;
# neither budget is reserved until both are available. Times are Redis microseconds.
# Key layout: user and global slots for each budget, then queue, liveness, turns.
_FAIR_ACQUIRE = """
local cap, total, token, ttl = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])
local uid, borrow = ARGV[5], ARGV[6] == '1'
local wait, chat_cap, chats = tonumber(ARGV[7]), tonumber(ARGV[8]), tonumber(ARGV[9])
local queue, expiry, served = KEYS[#KEYS-2], KEYS[#KEYS-1], KEYS[#KEYS]
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
for _, stale in ipairs(redis.call('ZRANGEBYSCORE', expiry, '-inf', now)) do
    redis.call('ZREM', queue, stale)
end
redis.call('ZREMRANGEBYSCORE', expiry, '-inf', now)
redis.call('ZREMRANGEBYSCORE', queue, '-inf', now - 60000000)
redis.call('ZREMRANGEBYSCORE', served, '-inf', now - 120000000)
local rank = redis.call('ZRANK', queue, token)
if not rank then
    local waiting = redis.call('ZRANGE', queue, 0, -1)
    if #waiting >= 128 then return {-1} end
    local owned = 0
    for _, entry in ipairs(waiting) do
        if string.match(entry, '^([^:]+):') == uid then owned = owned + 1 end
    end
    if owned >= 8 then return {-1} end
    rank = #waiting
    redis.call('ZADD', queue, now, token)
    redis.call('EXPIRE', queue, 90)
end
-- A dead API process must not block everyone for the entire queue timeout.
redis.call('ZADD', expiry, now + math.min(wait, 2000000), token)
redis.call('EXPIRE', expiry, 90)

local function slots(offset, size)
    local active, free = {}, nil
    for i = offset + size + 1, offset + 2 * size do
        local lease = redis.call('GET', KEYS[i])
        if not lease then free = free or i
        else
            local owner = string.match(lease, '^([^:]+):')
            if owner then active[owner] = (active[owner] or 0) + 1 end
        end
    end
    return active, free
end
local active, free = slots(0, total)
-- Count users, not individual submissions. One user's backlog must not
-- push the other front runners into the slow polling tier.
local delay = 30
if rank >= 2 * total then
    local seen, distinct = {}, 0
    for _, entry in ipairs(redis.call('ZRANGE', queue, 0, rank - 1)) do
        local user = string.match(entry, '^([^:]+):')
        if not seen[user] then
            seen[user] = true
            distinct = distinct + 1
        end
        if user == uid or distinct >= 2 * total then
            delay = 150
            break
        end
    end
end
if not free then return {0, delay} end
local chatting, chat_free = slots(2 * total, chats)
local best, load, turn, owner, deferred = nil, nil, nil, nil, false
local checked = {}
local waiting = redis.call('ZRANGE', queue, 0, -1, 'WITHSCORES')
for i = 1, #waiting, 2 do
    local entry = waiting[i]
    local user = string.match(entry, '^([^:]+):')
    local count = active[user] or 0
    local chat = string.find(entry, ':chat:', 1, true)
    if (borrow or count < cap)
       and (not chat or (chat_free and (borrow or (chatting[user] or 0) < chat_cap))) then
        local arrival = tonumber(waiting[i+1])
        local background = string.find(entry, ':bg:', 1, true)
        if not checked[user] then
            checked[user] = true
            -- A user's turn belongs to their oldest eligible entry, regardless
            -- of class. A client cannot jump ahead of peers by changing class.
            local last = tonumber(redis.call('ZSCORE', served, user) or 0)
            local since = math.max(arrival, last)
            if not best or count < load or (count == load and since < turn) then
                best, load, turn, owner = entry, count, since, user
                deferred = background and now - arrival < tonumber(ARGV[10])
            end
        elseif owner == user and deferred and not background then
            best, deferred = entry, false
        end
    end
end
if best ~= token then return {0, delay} end
local function user_slot(offset, size, limit)
    for i = offset + 1, offset + (borrow and size or math.min(size, limit)) do
        if redis.call('EXISTS', KEYS[i]) == 0 then return i end
    end
end
local personal = user_slot(0, total, cap)
if not personal then return {0, delay} end
local selected = {personal, free}
if string.find(token, ':chat:', 1, true) then
    local chat_personal = user_slot(2 * total, chats, chat_cap)
    if not chat_personal then return {0, delay} end
    selected[3], selected[4] = chat_personal, chat_free
end
for _, index in ipairs(selected) do
    redis.call('SET', KEYS[index], token, 'EX', ttl)
end
redis.call('ZREM', queue, token)
redis.call('ZREM', expiry, token)
redis.call('ZADD', served, now, uid)
redis.call('EXPIRE', served, 125)
return selected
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
local slots = tonumber(ARGV[2]) or #KEYS
for i = 1, slots do
    if redis.call('GET', KEYS[i]) == ARGV[1] then
        redis.call('DEL', KEYS[i])
        released = released + 1
    end
end
if released > 0 and #KEYS > slots then
    -- Even when the last slot was just returned, let an already waiting
    -- peer go before the previous owner's backlog.
    local clock = redis.call('TIME')
    local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
    redis.call('ZADD', KEYS[slots + 1], now, string.match(ARGV[1], '^([^:]+):'))
    redis.call('EXPIRE', KEYS[slots + 1], 125)
end
if #KEYS == slots + 3 then
    redis.call('ZREM', KEYS[slots + 2], ARGV[1])
    redis.call('ZREM', KEYS[slots + 3], ARGV[1])
end
return released
"""


@dataclass(frozen=True)
class ConcurrencyLease:
    keys: tuple[str, ...]
    token: str
    ttl_seconds: int
    served: str | None = None

    async def renew(self) -> bool:
        renewed = await async_redis_client.eval(
            _RENEW_SCRIPT, len(self.keys), *self.keys, self.token, self.ttl_seconds
        )
        return renewed == len(self.keys)

    async def release(self) -> None:
        try:
            keys = (*self.keys, self.served) if self.served else self.keys
            await async_redis_client.eval(
                _RELEASE_SCRIPT, len(keys), *keys, self.token, len(self.keys)
            )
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


def _slot_keys(action: str, user_id: int, total: int) -> list[str]:
    prefix = f"concurrency:{action}"
    return [
        RedisManager.make_key(f"{prefix}:{scope}:{slot}")
        for scope in (f"user:{user_id}", "global")
        for slot in range(total)
    ]


async def queued_lease(
    action: str, user_id: int, per_user: int, global_limit: int, *, chat: bool = False,
    background: bool = False, request_id: str = "",
) -> ConcurrencyLease | None:
    wait = min(max(float(settings.REQUEST_QUEUE_WAIT_SECONDS), 0.0), 60.0)
    if chat and action != "provider":
        raise ValueError("Only provider requests can also reserve a chat slot")
    if not wait and not chat:
        return await acquire_lease(action, user_id, per_user, global_limit)
    # Plain provider callers must also see whether earlier chat waiters are eligible.
    chat_total = settings.CHAT_MAX_CONCURRENT_GLOBAL if action == "provider" else 0
    chat_cap = settings.CHAT_MAX_CONCURRENT_PER_USER
    if min(per_user, global_limit) < 1 or (action == "provider" and min(chat_total, chat_cap) < 1):
        raise ValueError("Concurrency limits must be positive")
    ttl = max(30, int(settings.REQUEST_CONCURRENCY_LEASE_SECONDS))
    borrowing = wait > 0 and settings.REQUEST_BORROW_IDLE_SLOTS and action in {"provider", "chat"}
    slots = _slot_keys(action, user_id, global_limit) + _slot_keys("chat", user_id, chat_total)
    waiting, expiry, served = (
        RedisManager.make_key(f"concurrency:{action}:{name}")
        for name in ("waiting", "expiry", "served")
    )
    kind = "chat" if chat else "model"
    priority = "bg" if background else "ui"
    # The caller's opaque trace is only a lookup suffix, never the lease identity.
    trace = request_id if re.fullmatch("[a-f0-9]{32}", request_id) else ""
    token = f"{user_id}:{kind}:{priority}:{uuid.uuid4().hex}:{trace}"
    loop = asyncio.get_running_loop()
    deadline = loop.time() + wait
    acquire = async_redis_client.register_script(_FAIR_ACQUIRE)
    caller = asyncio.current_task()
    initial_cancels = caller.cancelling() if caller else 0
    acquired = False
    try:
        while True:
            remaining = max(0, deadline - loop.time())
            selected = await acquire(
                keys=[*slots, waiting, expiry, served],
                args=[
                    per_user,
                    global_limit,
                    token,
                    ttl,
                    str(user_id),
                    int(borrowing),
                    int(remaining * 1_000_000),
                    chat_cap,
                    chat_total,
                    int(min(2.0, wait / 3) * 1_000_000),
                ],
            )
            # A transport's internal wait_for can finish at exactly the same
            # instant as cancel(). Never start work on such a late reply.
            if caller and caller.cancelling() > initial_cancels:
                raise asyncio.CancelledError
            if selected[0] == -1 or (wait and loop.time() >= deadline):
                return None
            if selected[0] > 0:
                acquired = True
                return ConcurrencyLease(tuple(slots[i - 1] for i in selected), token, ttl, served)
            remaining = deadline - loop.time()
            if remaining <= 0:
                return None
            await asyncio.sleep(min(selected[1] / 1000, remaining))
            if loop.time() >= deadline:
                return None
    finally:
        if not acquired:
            # A cancelled RPC can still have succeeded in Redis. Withdraw both
            # the queue entry and all slots matching only this request's token.
            try:
                await async_redis_client.eval(
                    _RELEASE_SCRIPT,
                    len(slots) + 3,
                    *slots,
                    served,
                    waiting,
                    expiry,
                    token,
                    len(slots),
                )
            except Exception:
                logger.warning("Could not withdraw request; Redis expiry will clean up")


_REQUEST_PHASE = """
local prefix, suffix = ARGV[1] .. ':', ':' .. ARGV[2]
local function matches(entry)
    return entry and string.sub(entry, 1, #prefix) == prefix
        and string.sub(entry, -#suffix) == suffix
end
for i = 3, #KEYS do
    if matches(redis.call('GET', KEYS[i])) then return 2 end
end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000000 + tonumber(clock[2])
for _, entry in ipairs(redis.call('ZRANGE', KEYS[1], 0, 127)) do
    if matches(entry) and tonumber(redis.call('ZSCORE', KEYS[2], entry) or 0) > now then
        return 1
    end
end
return 0
"""


async def request_phase(user_id: int, request_id: str, action: str) -> str:
    """Read existing slots atomically. Never disclose other users or queue depth."""
    if not re.fullmatch("[a-f0-9]{32}", request_id) or action not in {"provider", "image"}:
        return "unknown"
    total = (settings.IMAGE_MAX_CONCURRENT_GLOBAL if action == "image"
             else settings.MODEL_MAX_CONCURRENT_GLOBAL)
    keys = [
        RedisManager.make_key(f"concurrency:{action}:{name}")
        for name in ("waiting", "expiry", *(f"global:{i}" for i in range(total)))
    ]
    phase = await async_redis_client.eval(_REQUEST_PHASE, len(keys), *keys, user_id, request_id)
    return ("unknown", "queued", "executing")[phase]


def chat_request_limit():
    return concurrency_limit(
        "provider",
        per_user=settings.MODEL_MAX_CONCURRENT_PER_USER,
        global_limit=settings.MODEL_MAX_CONCURRENT_GLOBAL,
        queue=True,
        chat=True,
    )


def concurrency_limit(
    action: str, *, per_user: int, global_limit: int, queue: bool = False, chat: bool = False
):
    """FastAPI dependency that holds a distributed lease through streaming responses."""
    from sqlalchemy.orm import object_session

    from app.api.deps import get_current_active_user
    from app.models.user import User

    def _prepare(user=Depends(get_current_active_user)):  # noqa: B008
        # Authentication was a read-only SELECT. Return its connection before
        # queueing or streaming; the handler can still use the request session.
        if queue and isinstance(user, User):
            db = object_session(user)
            if db and not (db.new or db.dirty or db.deleted) and len(db.identity_map) == 1:
                db.expunge(user)
                db.rollback()
        return user

    async def _hold(user=Depends(_prepare), *, request: Request = None):  # noqa: B008
        try:
            if queue:
                lease = await queued_lease(
                    action, user.id, per_user, global_limit, chat=chat,
                    background=bool(request and request.query_params.get("background") == "1"),
                    request_id=request.headers.get("x-request-id", "") if request else "",
                )
            else:
                lease = await acquire_lease(action, user.id, per_user, global_limit)
        except Exception:
            logger.exception("Request concurrency service unavailable")
            raise HTTPException(
                503, "并发控制服务暂不可用，请稍后重试。", headers={"Retry-After": "5"}
            ) from None
        if lease is None:
            raise HTTPException(
                429,
                "模型排队已满或等待超时，本次未调用模型。" if queue else "当前请求较多，请等待已有任务完成后重试。",
                headers={"Retry-After": "5", **({"X-Request-Phase": "rejected"} if queue else {})},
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
