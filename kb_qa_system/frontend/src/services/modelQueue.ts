// Live only: no prompts, credentials or queued operations enter the vault.
export type ModelPool = 'local' | 'shared' | 'image';
type Phase = 'waiting' | 'requesting' | 'queued' | 'executing' | 'streaming';
export interface ModelActivity {
  id: string;
  owner: string;
  pool: ModelPool;
  background: boolean;
  phase: Phase;
  since: number;
  characters: number;
}
interface Job extends ModelActivity {
  start: () => void;
  controller: AbortController;
  progress: (text: string) => void;
  remote: (phase: 'queued' | 'executing') => void;
}
const capacity = { local: 3, shared: 3, image: 1 };
const jobs = new Set<Job>();
const live = new WeakMap<AbortSignal, Job>();
const listeners = new Set<() => void>();
let snapshot: ModelActivity[] = [];
export const modelActivity = {
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  read: () => snapshot,
};
function publish() {
  snapshot = [...jobs].filter(j => !j.controller.signal.aborted)
    .map(({ id, owner, pool, background, phase, since, characters }) => ({ id, owner, pool, background, phase, since, characters }));
  listeners.forEach(listener => listener());
}

function dispatch(pool: ModelPool) {
  const same = [...jobs].filter(j => j.pool === pool);
  const waiting = same.filter(j => j.phase === 'waiting');
  if (!waiting.length || same.length - waiting.length >= capacity[pool]) return;
  // An older automatic step keeps its FIFO turn even under continuous interaction.
  const next = waiting.find(j => !j.background || Date.now() - j.since >= 5000) ?? waiting[0];
  next.start();
}

export class ModelTimeout extends Error {
  constructor(kind: 'waiting' | 'idle' | 'execution') {
    super(kind === 'waiting' ? '本机排队超时，尚未发送模型请求。'
      : (kind === 'idle' ? '模型长时间没有新输出，等待超时。' : '模型执行超时。') + '已停止等待，未自动重发。');
  }
}

export function modelTransport(signal?: AbortSignal | null) {
  const job = signal && live.get(signal);
  if (!job) return;
  return { id: job.id, background: job.background, action: job.pool === 'image' ? 'image' : 'provider', remote: job.remote };
}

type Call = { pool: ModelPool; owner: string; signal: AbortSignal; background?: boolean; timeout?: number; remote?: boolean };
export function scheduleModel<T>({ pool, owner, signal, background = false, timeout, remote = pool === 'shared' }: Call,
  run: (signal: AbortSignal, progress: (text: string) => void) => Promise<T>): Promise<T> {
  const cancelled = () => signal.reason instanceof ModelTimeout ? signal.reason : new DOMException('请求已取消', 'AbortError');
  if (signal.aborted) return Promise.reject(cancelled());
  if ([...jobs].filter(j => j.pool === pool && j.phase === 'waiting').length >= 8) {
    return Promise.reject(new Error('本机候补已满，请稍后再试。尚未发送模型请求。'));
  }
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let absolute: ReturnType<typeof setTimeout>, idle: ReturnType<typeof setTimeout>;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(absolute); clearTimeout(idle); clearTimeout(refresh);
      signal.removeEventListener('abort', abort);
      live.delete(controller.signal);
      jobs.delete(job);
      publish();
      // Finish synchronous lock/logout cancellation of all owners first.
      queueMicrotask(() => dispatch(pool));
    };
    const abort = () => {
      controller.abort(cancelled());
      if (job.phase === 'waiting') { finish(); reject(controller.signal.reason); }
      else publish();
    };
    const expire = (kind: 'idle' | 'execution') => controller.abort(new ModelTimeout(kind));
    function resetIdle() {
      clearTimeout(idle);
      idle = setTimeout(() => expire('idle'), 90_000);
    }
    function startClock() {
      clearTimeout(absolute);
      absolute = setTimeout(() => expire('execution'), timeout ?? 300_000);
      if (!timeout) resetIdle();
    }
    const job: Job = {
      owner, pool, background, controller, id: crypto.randomUUID().replace(/-/g, ''),
      phase: 'waiting', since: Date.now(), characters: 0,
      remote(phase) {
        if (!jobs.has(job) || controller.signal.aborted || !['requesting', 'queued'].includes(job.phase) || phase === job.phase) return;
        job.phase = phase; job.since = Date.now();
        if (phase === 'executing') startClock();
        publish();
      },
      progress(text) {
        if (!text || !jobs.has(job) || controller.signal.aborted) return;
        if (job.phase === 'requesting' || job.phase === 'queued') job.remote('executing');
        if (!timeout) resetIdle();
        job.phase = 'streaming';
        job.characters += text.length;
        if (!refresh) refresh = setTimeout(() => { refresh = undefined; publish(); }, 200);
      },
      start() {
        clearTimeout(absolute);
        job.phase = remote ? 'requesting' : 'executing';
        job.since = Date.now();
        live.set(controller.signal, job);
        // Some older account servers do not support probes. Bound that entire
        // wait without guessing when they granted a slot.
        if (remote) absolute = setTimeout(() => expire('execution'), 60_000 + (timeout ?? 90_000));
        else startClock();
        publish();
        void (async () => {
          try {
            controller.signal.throwIfAborted();
            const result = await run(controller.signal, job.progress);
            controller.signal.throwIfAborted();
            resolve(result);
          } catch (error) {
            reject(controller.signal.aborted ? controller.signal.reason : error);
          } finally { finish(); }
        })();
      },
    };
    absolute = setTimeout(() => { finish(); reject(new ModelTimeout('waiting')); }, 60_000);
    signal.addEventListener('abort', abort, { once: true });
    jobs.add(job);
    dispatch(pool);
    if (job.phase === 'waiting') publish();
  });
}
