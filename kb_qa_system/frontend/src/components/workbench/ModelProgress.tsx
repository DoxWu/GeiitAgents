import { useEffect, useState, useSyncExternalStore } from 'react';
import { modelActivity, type ModelActivity } from '@/services/modelQueue';

const labels = { waiting: '本机排队', requesting: '等待服务器响应', queued: '服务端排队', executing: '执行中', streaming: '正在输出' };
const pools = { local: '直连', shared: '云端', image: '生图' };

function Phase({ job }: { job: ModelActivity }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="text-xs text-ink-secondary">
    {job.background ? '后台 · ' : ''}{pools[job.pool]} · {labels[job.phase]} {Math.max(0, Math.floor((Date.now() - job.since) / 1000))} 秒
    {job.characters > 0 && ' · 已收到 ' + job.characters + ' 字符'}
  </span>;
}

export function ModelProgress({ owner, fallback }: { owner: string; fallback?: string }) {
  const jobs = useSyncExternalStore(modelActivity.subscribe, modelActivity.read);
  const job = jobs.find(item => item.owner === owner);
  return job ? <Phase job={job} /> : fallback ?? null;
}

export function ModelQueueSummary() {
  const jobs = useSyncExternalStore(modelActivity.subscribe, modelActivity.read);
  if (!jobs.length) return null;
  const waiting = jobs.filter(item => item.phase === 'waiting' || item.phase === 'queued').length;
  return <div className="px-2 text-xs text-ink-secondary" role="status">模型请求 {jobs.length} · 排队 {waiting}</div>;
}
