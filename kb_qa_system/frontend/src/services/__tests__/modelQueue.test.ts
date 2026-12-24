import { afterEach, expect, it, vi } from 'vitest';
import { modelActivity, scheduleModel } from '../modelQueue';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); expect(modelActivity.read()).toEqual([]); });

it('keeps pools independent and gives a waiting interaction one turn before ageing the background request', async () => {
  vi.useFakeTimers();
  const signal = new AbortController().signal;
  const order: string[] = [];
  const finish: (() => void)[] = [];
  function submit(owner: string, background = false) {
    return scheduleModel({ signal, owner, pool: 'image', background }, async () => {
      order.push(owner);
      await new Promise<void>(done => finish.push(done));
    });
  }
  const a = submit('running'), b = submit('automatic', true), c = submit('manual');
  await scheduleModel({ signal, owner: 'chat', pool: 'local' }, async () => order.push('chat'));
  expect(order).toEqual(['running', 'chat']);
  finish.shift()!(); await a; await vi.advanceTimersByTimeAsync(0);
  expect(order[order.length - 1]).toBe('manual');
  await vi.advanceTimersByTimeAsync(5001);
  const d = submit('later');
  finish.shift()!(); await c; await vi.advanceTimersByTimeAsync(0);
  expect(order[order.length - 1]).toBe('automatic');
  finish.shift()!(); await b; await vi.advanceTimersByTimeAsync(0);
  finish.shift()!(); await d;
  expect(order).toEqual(['running', 'chat', 'manual', 'automatic', 'later']);
});

it('withdraws cancelled and expired waiters without invoking them', async () => {
  vi.useFakeTimers();
  const cancel = new AbortController(), signal = new AbortController().signal;
  let release!: () => void;
  const running = scheduleModel({ signal, owner: 'active', pool: 'image' }, () => new Promise<void>(done => { release = done; }));
  const send = vi.fn();
  const pending = scheduleModel({ signal: cancel.signal, owner: 'cancel', pool: 'image' }, send);
  cancel.abort();
  await expect(pending).rejects.toThrow('取消');
  const timeout = expect(scheduleModel({ signal, owner: 'wait', pool: 'image' }, send)).rejects.toThrow('尚未发送');
  await vi.advanceTimersByTimeAsync(60_000);
  await timeout;
  release(); await running;
  expect(send).not.toHaveBeenCalled();
});

it('keeps an active stream beyond two minutes, then stops on silence without resubmission', async () => {
  vi.useFakeTimers();
  const receive = vi.fn((signal: AbortSignal, progress: (v: string) => void) => new Promise<void>((_, reject) => {
    setTimeout(() => progress('a'), 75_000);
    setTimeout(() => progress('b'), 150_000);
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const result = expect(scheduleModel({ owner: 'chat', pool: 'local', signal: new AbortController().signal }, receive)).rejects.toThrow('没有新输出');
  await vi.advanceTimersByTimeAsync(239_999);
  expect(modelActivity.read()[0]).toMatchObject({ phase: 'streaming', characters: 2 });
  await vi.advanceTimersByTimeAsync(1);
  await result;
  expect(receive).toHaveBeenCalledTimes(1);
});
