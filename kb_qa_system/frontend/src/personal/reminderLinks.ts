import type { ReminderRecurrence, ReminderStatus, ServerReminder } from '@/api/personal';
import type { PersonalItem } from './items';
import { reminderForm, type ReminderDraft } from './reminderDraft';
import { wallTime } from './reminderTime';

// This is a local receipt, never a server todo_id. No note content or mail body.
export interface ReminderLink {
  owner: string;
  itemId: string;
  requestId: string;
  reminderId: number;
  revision: number;
  subject: string;
  status: ReminderStatus;
  recurrence: ReminderRecurrence;
  nextRunAt: string | null;
  timezone: string;
  archived: boolean;
  serverUpdatedAt: string;
  syncedAt: string;
}
export const reminderStatuses: Record<ReminderStatus, string> = { active: '运行中', paused: '已暂停', cancelled: '已取消', completed: '已结束' };
export const reminderRules: Record<ReminderRecurrence, string> = { once: '一次', daily: '每天', weekly: '每周' };
export const MAX_REMINDER_LINKS = 10000;

export function draftForItem(owner: string, item: PersonalItem): ReminderDraft {
  const form = reminderForm();
  const kind = item.kind === 'todo' ? '待办' : '笔记';
  form.subject = kind + '提醒';
  form.body = '请打开工作台查看关联的' + kind + '。';
  if (item.kind === 'todo' && item.dueAt && Date.parse(item.dueAt) > Date.now()) {
    form.time = wallTime(item.dueAt, form.timezone);
    form.selected = item.dueAt;
  }
  return { owner, itemId: item.id, form, updatedAt: new Date().toISOString() };
}

export function reminderReceipt(owner: string, itemId: string, row: ServerReminder): ReminderLink {
  return { owner, itemId, requestId: row.request_id, reminderId: row.id, revision: row.revision,
    subject: row.subject, status: row.status, recurrence: row.recurrence, nextRunAt: row.next_run_at,
    timezone: row.timezone, archived: !!row.archived_at, serverUpdatedAt: row.updated_at, syncedAt: new Date().toISOString() };
}

// An absent result can mean a different filter, page, archive or an offline server.
// Only advance receipts actually returned for the same owner and both server IDs.
export function refreshedLinks(links: ReminderLink[], owner: string, rows: ServerReminder[]): ReminderLink[] {
  const byRequest = new Map(rows.map(row => [row.request_id, row]));
  let changed = false;
  const next = links.map(link => {
    const row = link.owner === owner && byRequest.get(link.requestId);
    if (!row || row.id !== link.reminderId || row.revision < link.revision ||
      (row.revision === link.revision && Date.parse(row.updated_at) < Date.parse(link.serverUpdatedAt))) return link;
    changed = true;
    return reminderReceipt(owner, link.itemId, row);
  });
  return changed ? next : links;
}

export function validateReminderLinks(links: ReminderLink[], items: PersonalItem[], drafts: ReminderDraft[]) {
  const ids = new Set(items.map(item => item.id)), keys = new Set<string>();
  const invalid = () => { throw new Error('本机提醒关联无效，请检查备份或对应记录。'); };
  if (links.length > MAX_REMINDER_LINKS) invalid();
  for (const link of links) {
    const key = JSON.stringify([link.owner, link.requestId]);
    if (!ids.has(link.itemId) || keys.has(key)) invalid();
    keys.add(key);
    try { new Intl.DateTimeFormat('en', { timeZone: link.timezone }); } catch { invalid(); }
  }
  for (const draft of drafts) if (draft.itemId !== undefined && (!ids.has(draft.itemId) || draft.original || draft.attempt?.kind === 'edit')) invalid();
}
