"""Small opt-in multi-process trial against an isolated local Redis, without providers."""

import asyncio
import os
import uuid
from concurrent.futures import ProcessPoolExecutor
from math import ceil
from multiprocessing import get_context

import pytest


async def wait_until(predicate):
    async with asyncio.timeout(15):
        while not await predicate():
            await asyncio.sleep(0.01)


def _worker(prefix, port, primary):
    from redis.asyncio import Redis

    from app.services import request_concurrency as queue

    async def exercise():
        async with Redis(host="127.0.0.1", port=port) as client:
            queue.async_redis_client = client
            queue.RedisManager.make_key = staticmethod(lambda key: prefix + key)
            queue.settings.REQUEST_QUEUE_WAIT_SECONDS = 8
            queue.settings.REQUEST_BORROW_IDLE_SLOTS = True
            waiting = prefix + "concurrency:provider:waiting"
            clock = asyncio.get_running_loop().time
            samples = []

            async def request(uid):
                start = clock()
                lease = await queue.queued_lease("provider", uid, 1, 3)
                samples.append(
                    (uid, round(1000 * (clock() - start)), lease.token if lease else None)
                )
                if lease:
                    try:
                        await asyncio.sleep(0.04 if uid != 1 else 0.1)
                    finally:
                        await lease.release()

            async def backlog():
                return await client.zcard(waiting) == 14

            if primary:
                # An idle queue permits one caller to occupy all three slots.
                held = [await queue.queued_lease("provider", 1, 1, 3) for _ in range(3)]
                assert all(held)
                await client.set(prefix + "held", 1, ex=20)
                tasks = [asyncio.create_task(request(1)) for _ in range(9)]
                await wait_until(backlog)
                # Wait until the ninth local waiter has actually been refused.
                await asyncio.wait_for(asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED), 2)
                assert samples == [(1, samples[0][1], None)]
                for lease in held:
                    await lease.release()
            else:
                await wait_until(lambda: client.exists(prefix + "held"))
                tasks = [asyncio.create_task(request(uid)) for uid in (2, 3) for _ in range(3)]
            await asyncio.gather(*tasks)
            return os.getpid(), samples

    return asyncio.run(exercise())


@pytest.mark.skipif(
    not os.getenv("TEST_QUEUE_REDIS_PORT"), reason="requires disposable loopback Redis"
)
def test_two_replicas_share_fair_queue():
    from redis import Redis

    port = int(os.environ["TEST_QUEUE_REDIS_PORT"])
    prefix = "trial:" + uuid.uuid4().hex + ":"
    with Redis(host="127.0.0.1", port=port) as client:
        try:
            with ProcessPoolExecutor(max_workers=2, mp_context=get_context("spawn")) as pool:
                jobs = [pool.submit(_worker, prefix, port, primary) for primary in (True, False)]
                (first, a), (second, b) = [job.result(timeout=40) for job in jobs]
            assert first != second
            samples = a + b
            assert len({token for _, _, token in samples if token}) == 14
            for uid, expected in [(1, 8), (2, 3), (3, 3)]:
                times = sorted(ms for user, ms, token in samples if user == uid and token)
                rejected = sum(user == uid and not token for user, _, token in samples)
                assert len(times) == expected and rejected == int(uid == 1)
                print(
                    f"uid={uid} admitted={len(times)} rejected={rejected} p95_ms={times[ceil(0.95 * len(times)) - 1]}"
                )
            keys = list(client.scan_iter(match=prefix + "concurrency:*"))
            assert all(key.endswith(b":served") for key in keys)
        finally:
            keys = list(client.scan_iter(match=prefix + "*"))
            if keys:
                client.delete(*keys)


def _mixed_worker(prefix, port, seconds, primary):
    from time import monotonic

    from redis.asyncio import Redis

    from app.core.redis import create_async_pool
    from app.services import request_concurrency as queue

    async def run():
        async with Redis.from_pool(create_async_pool(f"redis://127.0.0.1:{port}/0")) as client:
            queue.async_redis_client = client
            queue.RedisManager.make_key = staticmethod(lambda key: prefix + key)
            queue.settings.REQUEST_QUEUE_WAIT_SECONDS = 8
            queue.settings.REQUEST_BORROW_IDLE_SLOTS = True
            waiting = prefix + "concurrency:provider:waiting"
            samples = []

            async def submit(uid, stop):
                while monotonic() < stop:
                    start = monotonic()
                    lease = await queue.queued_lease("provider", uid, 1, 3, background=uid == 1)
                    admitted = monotonic()
                    try:
                        if lease:
                            await asyncio.sleep(0.6 if uid == 1 else 0.06)
                    finally:
                        samples.append(
                            (uid, start, admitted, monotonic(), lease.token if lease else None)
                        )
                        if lease:
                            await lease.release()
                    if uid != 1 or not lease:
                        await asyncio.sleep(0.02)

            # The first three holds are setup, excluded from the measured samples.
            if primary:
                await wait_until(lambda: client.exists(prefix + "ready"))
                held = [await queue.queued_lease("provider", 1, 1, 3) for _ in range(3)]
                assert all(held)
                stop = monotonic() + seconds
                await client.set(prefix + "until", str(stop), ex=seconds + 15)
                tasks = [asyncio.create_task(submit(1, stop)) for _ in range(7)]

                async def full():
                    return await client.zcard(waiting) == 10

                await wait_until(full)
                await asyncio.sleep(0.3)
                for lease in held:
                    await lease.release()
            else:
                await client.set(prefix + "ready", 1, ex=20)
                await wait_until(lambda: client.exists(prefix + "until"))
                stop = float(await client.get(prefix + "until"))
                tasks = [asyncio.create_task(submit(uid, stop)) for uid in (2, 3, 4)]
            await asyncio.gather(*tasks)
            return os.getpid(), stop, samples

    return asyncio.run(run())


@pytest.mark.skipif(
    not (os.getenv("TEST_QUEUE_REDIS_PORT") and os.getenv("TEST_QUEUE_MIX_SECONDS")),
    reason="opt-in sustained run against a disposable loopback Redis",
)
def test_sustained_long_and_short_requests():
    from redis import Redis

    seconds = int(os.environ["TEST_QUEUE_MIX_SECONDS"])
    assert seconds >= 10
    port = int(os.environ["TEST_QUEUE_REDIS_PORT"])
    prefix = "mixed:" + uuid.uuid4().hex + ":"
    with Redis(host="127.0.0.1", port=port) as client:
        try:
            with ProcessPoolExecutor(max_workers=2, mp_context=get_context("spawn")) as pool:
                jobs = [pool.submit(_mixed_worker, prefix, port, seconds, p) for p in (True, False)]
                (first, stop, a), (second, _, b) = [
                    job.result(timeout=seconds + 40) for job in jobs
                ]
            assert first != second
            samples = a + b
            starts = [s for s in samples if s[4]]
            assert len({s[4] for s in starts}) == len(starts)
            events = [(s[2], 1) for s in starts] + [(s[3], -1) for s in starts]
            active = 0
            for _, change in sorted(events):
                active += change
                assert 0 <= active <= 3
            for uid in (1, 2, 3, 4):
                times = sorted(round((s[2] - s[1]) * 1000) for s in starts if s[0] == uid)
                rejected = sum(s[0] == uid and not s[4] for s in samples)
                during = sum(s[0] == uid and s[3] <= stop for s in starts)
                assert times and during > 0 and rejected == 0
                # Drain completions after the window must not hide starvation.
                for offset in range(10, seconds + 1, 10):
                    start = stop - seconds + offset - 10
                    assert any(s[0] == uid and start <= s[3] < start + 10 for s in starts)
                print(
                    f"uid={uid} admitted={len(times)} completed_in_window={during} rejected={rejected} "
                    f"p50_ms={times[ceil(0.5 * len(times)) - 1]} p95_ms={times[ceil(0.95 * len(times)) - 1]} "
                    f"max_ms={max(times)}"
                )
            assert all(
                k.endswith(b":served") for k in client.scan_iter(match=prefix + "concurrency:*")
            )
        finally:
            keys = list(client.scan_iter(match=prefix + "*"))
            if keys:
                client.delete(*keys)
