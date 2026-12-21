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
            await asyncio.sleep(.01)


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
                samples.append((uid, round(1000 * (clock() - start)), lease.token if lease else None))
                if lease:
                    try:
                        await asyncio.sleep(.04 if uid != 1 else .1)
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


@pytest.mark.skipif(not os.getenv("TEST_QUEUE_REDIS_PORT"), reason="requires disposable loopback Redis")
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
                print(f"uid={uid} admitted={len(times)} rejected={rejected} p95_ms={times[ceil(.95 * len(times)) - 1]}")
            keys = list(client.scan_iter(match=prefix + "concurrency:*"))
            assert all(key.endswith(b":served") for key in keys)
        finally:
            keys = list(client.scan_iter(match=prefix + "*"))
            if keys:
                client.delete(*keys)
