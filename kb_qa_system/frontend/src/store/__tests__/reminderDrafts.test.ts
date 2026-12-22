import { webcrypto } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { draftForItem } from '@/personal/reminderLinks';
import { exportVaultBackup, importVaultBackup } from '@/services/vaultBackup';
import { validateVaultBackup } from '@/services/vaultBackupSchema';
import { exportPersonalItems } from '@/personal/items';
import type { ServerReminder } from '@/api/personal';
import { TextEncoder, TextDecoder } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkbenchStore as store, VAULT_STORAGE_KEY } from '../workbenchStore';
import { useAuthStore } from '../authStore';
import { reminderForm, reminderOwner, type ReminderDraft } from '@/personal/reminderDraft';

const password = 'reminder-draft-test';
const user = { id: 71, email: 'draft@example.test' } as NonNullable<ReturnType<typeof useAuthStore.getState>['user']>;
const owner = reminderOwner(user.id, user.email);
function draft(): ReminderDraft { return { owner, form: { ...reminderForm(), subject: '保密提醒草稿', body: '提醒原文', time: '2099-01-01T09:00' }, updatedAt: new Date().toISOString() }; }
beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('TextDecoder', TextDecoder);
  localStorage.clear(); useAuthStore.setState({ user, isAuthenticated: true }); await store.getState().unlock(password);
});
afterEach(async () => { vi.restoreAllMocks(); await store.getState().lock(); useAuthStore.setState({ user: null, isAuthenticated: false }); vi.unstubAllGlobals(); });

it('flushes pending debounce on lock and restores encrypted owner-scoped drafts and attempts', async () => {
  const value = draft(); value.attempt = { kind: 'create', payload: { request_id: crypto.randomUUID(), subject: value.form.subject, body: value.form.body, timezone: 'UTC', recurrence: 'once', next_run_at: '2099-01-01T09:00:00Z' } };
  store.getState().stageReminderDraft(value);
  expect(store.getState().reminderDraftSaving).toBe(true);
  await store.getState().lock(); expect(store.getState().reminderDrafts).toEqual([]);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain(value.form.subject);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain(value.attempt.payload.request_id);
  await store.getState().unlock(password);
  expect(store.getState().reminderDrafts).toEqual([value]);
  useAuthStore.setState({ user: { ...user, id: 72 } });
  expect(() => store.getState().stageReminderDraft(value)).toThrow('所属账号');
  await expect(store.getState().removeReminderDraft(owner)).rejects.toThrow('所属账号');
  expect(store.getState().reminderDrafts).toEqual([value]);
});

it('does not acknowledge quota failures and retries only encryption without duplicating a draft', async () => {
  store.getState().stageReminderDraft(draft());
  const fail = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  await expect(store.getState().flushReminderDraft()).rejects.toThrow('保存失败');
  expect(store.getState().reminderDraftSaving).toBe(true);
  fail.mockRestore(); await store.getState().flushReminderDraft();
  expect(store.getState().reminderDraftSaving).toBe(false);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().reminderDrafts).toHaveLength(1);
  await store.getState().removeReminderDraft(owner);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().reminderDrafts).toEqual([]);
});

it('stores reusable template content without any schedule or submit identity and enforces owner and limits', async () => {
  const value = { id: crypto.randomUUID(), owner, name: '周报', subject: '提醒', body: '核对内容', timezone: 'Asia/Shanghai', recurrence: 'weekly' as const };
  await store.getState().saveReminderTemplate(value);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().reminderTemplates).toEqual([value]);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain(value.body);
  await expect(store.getState().saveReminderTemplate({ ...value, timezone: 'Invalid/Zone' })).rejects.toThrow('时区');
  await expect(store.getState().saveReminderTemplate({ ...value, owner: 'other' })).rejects.toThrow('所属账号');
  await store.getState().removeReminderTemplate(owner, value.id);
  expect(store.getState().reminderTemplates).toEqual([]);
});

it('keeps the last submission checkpoint in memory when clearing it cannot be encrypted', async () => {
  const value = draft(); store.getState().stageReminderDraft(value); await store.getState().flushReminderDraft();
  const fail = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  await expect(store.getState().removeReminderDraft(owner)).rejects.toThrow('保存失败');
  expect(store.getState().reminderDrafts).toEqual([value]);
  fail.mockRestore(); await store.getState().removeReminderDraft(owner);
  expect(store.getState().reminderDrafts).toEqual([]);
});

async function fixture() {
  const dueAt = '2099-01-01T09:00:00.000Z';
  const item = await store.getState().savePersonalItem(crypto.randomUUID(), { kind: 'todo', title: '私密标题', content: '私密资料', tags: ['私密'], priority: 'normal', status: 'open', dueAt }, 0);
  const value = draftForItem(owner, item);
  const row: ServerReminder = { id: 12, request_id: crypto.randomUUID(), subject: '确认截止时间', body: '邮件正文', timezone: value.form.timezone, recurrence: 'once', next_run_at: dueAt,
    status: 'active', revision: 1, todo_id: null, last_run_at: null, recipient: user.email, created_at: item.createdAt, updated_at: item.updatedAt, archived_at: null };
  value.attempt = { kind: 'create', payload: { request_id: row.request_id, subject: row.subject, body: row.body, timezone: row.timezone, recurrence: row.recurrence, next_run_at: dueAt } };
  return { item, value, row };
}

it('preserves a linked request checkpoint on mismatched confirmation or disk failure and accepts the same receipt once', async () => {
  const { item, value, row } = await fixture();
  expect(value.form.selected).toBe(item.kind === 'todo' && item.dueAt);
  expect(JSON.stringify(value.form)).not.toContain('私密');
  store.getState().stageReminderDraft(value); await store.getState().flushReminderDraft();
  await expect(store.getState().removeReminderDraft(owner, { ...row, request_id: crypto.randomUUID() })).rejects.toThrow('原提交');
  expect(store.getState().reminderLinks).toEqual([]);
  const fail = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
  await expect(store.getState().removeReminderDraft(owner, row)).rejects.toThrow('保存失败');
  expect(store.getState().reminderDrafts).toEqual([value]);
  fail.mockRestore();
  await store.getState().removeReminderDraft(owner, row);
  await store.getState().lock();
  expect(store.getState().reminderLinks).toEqual([]);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain(row.request_id);
  await store.getState().unlock(password);
  expect(store.getState().reminderDrafts).toEqual([]);
  expect(store.getState().reminderLinks).toEqual([expect.objectContaining({ itemId: item.id, requestId: row.request_id, status: 'active' })]);
  expect(JSON.stringify(store.getState().reminderLinks)).not.toContain(row.body);
  const plaintext = exportPersonalItems(store.getState().personalItems, 'json');
  for (const secret of [owner, row.subject, row.request_id]) expect(plaintext).not.toContain(secret);
});

it('does not lose a receipt during edits, partial queries, stale responses or account changes', async () => {
  const { item, row } = await fixture();
  await store.getState().linkReminder(owner, item.id, row);
  await expect(store.getState().linkReminder(owner, item.id, row)).rejects.toThrow('已有本机关联');
  await store.getState().syncReminderLinks(owner, [{ ...row, status: 'cancelled', revision: 2, next_run_at: null }]);
  const latest = store.getState().reminderLinks[0];
  expect(latest.status).toBe('cancelled');
  await store.getState().syncReminderLinks(owner, [row]);
  await store.getState().syncReminderLinks(owner, [{ ...row, id: 18, revision: 3 }]);
  await store.getState().syncReminderLinks(owner, []);
  await store.getState().archivePersonalItems([{ id: item.id, revision: 1 }], true);
  useAuthStore.setState({ user: { ...user, id: 72 } });
  await expect(store.getState().syncReminderLinks(owner, [row])).rejects.toThrow('所属账号');
  await expect(store.getState().unlinkReminder(latest)).rejects.toThrow('所属账号');
  expect(store.getState().reminderLinks).toEqual([latest]);
  useAuthStore.setState({ user });
  await store.getState().unlinkReminder(latest);
  expect(store.getState().reminderLinks).toEqual([]);
  expect(store.getState().personalItems[0].archivedAt).toBeTruthy();
});

it('round-trips a local link and a second pending create, then safely detaches both on local deletion', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const { item, row, value } = await fixture();
  await store.getState().linkReminder(owner, item.id, { ...row, id: 22, request_id: crypto.randomUUID() });
  store.getState().stageReminderDraft(value);
  const { personalItems, reminderLinks, reminderDrafts } = store.getState();
  const data = { profiles: [], conversations: [], personalItems, reminderLinks, reminderDrafts };
  const { file } = await exportVaultBackup(data, password);
  const restored = await importVaultBackup(file, password);
  expect(restored.data).toEqual(data);
  expect(restored.summary.reminderLinks).toBe(1);
  expect(restored.summary.restoreSteps?.join('')).toContain('核查关联提醒');
  await expect(validateVaultBackup({ ...data, personalItems: [] })).rejects.toThrow();
  await expect(validateVaultBackup({ ...data, reminderLinks: [...reminderLinks, ...reminderLinks] })).rejects.toThrow();
  await store.getState().removePersonalItem(item.id, item.revision);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().reminderLinks).toEqual([]);
  expect(store.getState().reminderDrafts[0].itemId).toBeUndefined();
  expect(store.getState().reminderDrafts[0].attempt).toEqual(value.attempt);
  await store.getState().removeReminderDraft(owner, row);
  expect(store.getState().reminderLinks).toEqual([]);
});
