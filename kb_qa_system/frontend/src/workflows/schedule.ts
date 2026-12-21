import { validateWorkflowInput, type WorkflowInput } from './definition';

export type WorkflowScheduleKind = 'interval' | 'event';
export type WorkflowScheduleStatus = 'enabled' | 'paused' | 'awaiting-device' | 'awaiting-authorization' | 'error';

export interface WorkflowEvent { id: string; sourceId: string; artifactId?: string; createdAt: string }
export interface WorkflowSchedule {
  pendingEvents?: WorkflowEvent[];
  lastEventId?: string;
  recentEventIds?: string[];
  eventInput?: 'fixed' | 'reference' | 'csv';
  coalesce?: boolean;
  id: string;
  workflowId: string;
  workflowRevision: number;
  kind: WorkflowScheduleKind;
  intervalMinutes?: number;
  eventName?: string;
  input: WorkflowInput;
  profileId: string;
  enabled: boolean;
  status: WorkflowScheduleStatus;
  nextRunAt?: string;
  lastRunAt?: string;
  lastError?: string;
  updatedAt: string;
}

const fail = (message = '工作流触发配置无效。'): never => { throw new Error(message); };
const text = (value: unknown, max: number, min = 0): string => {
  if (typeof value !== 'string' || value.length > max || value.trim().length < min || value.includes('\0')) fail();
  return value as string;
};
const date = (value: unknown) => { const parsed = text(value, 40, 1); if (!Number.isFinite(Date.parse(parsed))) fail(); };

export function validateWorkflowSchedule(value: unknown): WorkflowSchedule {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  const allowed = ['id', 'workflowId', 'workflowRevision', 'kind', 'intervalMinutes', 'eventName', 'input', 'profileId', 'enabled', 'status', 'nextRunAt', 'lastRunAt', 'lastError', 'updatedAt', 'pendingEvents', 'lastEventId', 'recentEventIds', 'eventInput', 'coalesce'];
  if (Object.keys(record).some(key => !allowed.includes(key))) fail();
  text(record.id, 200, 1); text(record.workflowId, 200, 1); text(record.profileId, 200);
  if (!Number.isInteger(record.workflowRevision) || Number(record.workflowRevision) < 1 || Number(record.workflowRevision) > 1_000_000) fail();
  if (record.kind !== 'interval' && record.kind !== 'event') fail();
  if (record.kind === 'interval') {
    if (!Number.isInteger(record.intervalMinutes) || Number(record.intervalMinutes) < 5 || Number(record.intervalMinutes) > 43_200) fail('定时触发间隔须为 5 分钟至 30 天。');
    if (record.eventName !== undefined) fail();
  } else {
    text(record.eventName, 100, 1);
    if (record.intervalMinutes !== undefined) fail();
  }
  if (record.eventInput !== undefined && !['fixed','reference','csv'].includes(String(record.eventInput))) fail();
  if (record.coalesce !== undefined && typeof record.coalesce !== 'boolean') fail();
  if (record.lastEventId !== undefined) text(record.lastEventId, 200, 1);
  if (record.recentEventIds !== undefined) {
    const ids = record.recentEventIds;
    if (record.kind !== 'event' || !Array.isArray(ids) || ids.length > 256 || new Set(ids).size !== ids.length) return fail();
    ids.forEach(id => text(id, 200, 1));
  }
  if (record.pendingEvents !== undefined) {
    if (record.kind !== 'event' || !Array.isArray(record.pendingEvents) || record.pendingEvents.length > 100) fail();
    const ids = new Set<string>();
    for (const e of record.pendingEvents as WorkflowEvent[]) {
      if (!e || Object.keys(e).some(k => !['id','sourceId','artifactId','createdAt'].includes(k)) || ids.has(e.id)) fail();
      text(e.id, 200, 1); text(e.sourceId, 200, 1); date(e.createdAt); ids.add(e.id);
      if (e.artifactId !== undefined) text(e.artifactId, 200, 1);
    }
  }
  validateWorkflowInput(record.input);
  if (typeof record.enabled !== 'boolean' || !['enabled', 'paused', 'awaiting-device', 'awaiting-authorization', 'error'].includes(String(record.status))) fail();
  if (record.nextRunAt !== undefined) date(record.nextRunAt);
  if (record.lastRunAt !== undefined) date(record.lastRunAt);
  if (record.lastError !== undefined) text(record.lastError, 1000);
  date(record.updatedAt);
  return JSON.parse(JSON.stringify(value)) as WorkflowSchedule;
}

export function nextIntervalAt(schedule: Pick<WorkflowSchedule, 'intervalMinutes'>, from = new Date()): string {
  const minutes = schedule.intervalMinutes;
  if (!Number.isInteger(minutes) || minutes! < 5 || minutes! > 43_200) throw new Error('定时触发间隔无效。');
  return new Date(from.getTime() + minutes! * 60_000).toISOString();
}

export function isDue(schedule: WorkflowSchedule, now = new Date()): boolean {
  return schedule.enabled && schedule.status === 'enabled' && Boolean(schedule.nextRunAt) && Date.parse(schedule.nextRunAt!) <= now.getTime();
}

// Retain the last 256 consumed or deliberately coalesced deliveries, including across restarts.
export function rememberEvents(schedule: WorkflowSchedule, ids: string[]): string[] {
  return [...new Set([...(schedule.recentEventIds ?? []), ...(schedule.lastEventId ? [schedule.lastEventId] : []), ...ids])].slice(-256);
}

export function consumeEvent(schedule: WorkflowSchedule, eventId: string, now: string): WorkflowSchedule {
  if (schedule.pendingEvents?.[0]?.id !== eventId) return fail('待处理事件已改变，请重新核对。');
  const pendingEvents = schedule.pendingEvents.slice(1);
  return { ...schedule, pendingEvents, lastEventId: eventId, recentEventIds: rememberEvents(schedule, [eventId]),
    nextRunAt: schedule.enabled && pendingEvents.length ? now : undefined, updatedAt: now,
    status: schedule.enabled ? 'enabled' : 'paused', lastError: schedule.enabled ? undefined : schedule.lastError };
}

export function scheduleEvent(schedule: WorkflowSchedule, eventName: string, now = new Date(), event?: WorkflowEvent, running = false): WorkflowSchedule {
  if (!schedule.enabled || schedule.kind !== 'event' || schedule.eventName !== eventName) return schedule;
  if (event) {
    const queue = schedule.pendingEvents ?? [];
    if (schedule.lastEventId === event.id || schedule.recentEventIds?.includes(event.id) || queue.some(e => e.id === event.id)) return schedule;
    if (queue.length >= 100 && !schedule.coalesce) return { ...schedule, status: 'error', lastError: '事件已积压 100 条，请先处理队列。新事件未入队。' };
    const keep = schedule.coalesce ? (running || schedule.status !== 'enabled' ? 1 : 0) : queue.length;
    const removed = queue.slice(keep);
    const pendingEvents = [...queue.slice(0, keep), event];
    return { ...schedule, pendingEvents, ...(removed.length ? { recentEventIds: rememberEvents(schedule, removed.map(e => e.id)) } : {}),
      nextRunAt: now.toISOString(), updatedAt: now.toISOString() };
  }
  if (schedule.status !== 'enabled') return schedule;
  return { ...schedule, nextRunAt: now.toISOString(), updatedAt: now.toISOString() };
}
