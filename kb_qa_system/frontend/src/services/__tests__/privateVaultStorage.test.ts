import { webcrypto } from 'node:crypto';
import { TextDecoder, TextEncoder } from 'node:util';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrivateVault } from '../privateVault';
import { IndexedDbVaultStorage } from '../privateVaultStorage';
import type { VaultData } from '@/types/workbench';

const key = 'geiit.workbench.encrypted.v1';
const password = 'idb-test-passphrase';
const data: VaultData = { profiles: [], conversations: [] };
let factory: IDBFactory;
let stores: IndexedDbVaultStorage[];

function storage() {
  const value = new IndexedDbVaultStorage(factory);
  stores.push(value);
  return value;
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('TextDecoder', TextDecoder);
  localStorage.clear(); factory = new IDBFactory(); stores = [];
});
afterEach(() => { stores.forEach(value => value.close()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('migrates a legacy localStorage ciphertext on its first IndexedDB write', async () => {
  const legacy = new PrivateVault(localStorage, key);
  await legacy.unlock(password); await legacy.save(data);
  const previous = localStorage.getItem(key)!;
  const nextData: VaultData = { profiles: [], conversations: [], personalItems: [] };
  const current = new PrivateVault(storage(), key);
  await expect(current.unlock(password)).resolves.toEqual(data);
  await current.save(nextData);
  expect(localStorage.getItem(key)).not.toBe(previous);
  current.lock(); legacy.lock();
  await expect(new PrivateVault(storage(), key).unlock(password)).resolves.toEqual(nextData);
});

it('keeps a snapshot larger than the measured localStorage limit in encrypted IndexedDB', async () => {
  const current = new PrivateVault(storage(), key);
  await current.unlock(password);
  const large: VaultData = { profiles: [], conversations: [], personalItems: [], reminderDrafts: [] };
  large.conversations = [{ id: 'large', title: 'large', profileId: '', updatedAt: new Date().toISOString(), messages: [
    { id: 'message', role: 'user', content: 'x'.repeat(6 * 1024 * 1024), createdAt: new Date().toISOString() },
  ] }];
  await current.save(large);
  expect(localStorage.getItem(key)).toMatch(/^geiit-indexeddb-v1:/);
  current.lock();
  const reopened = new PrivateVault(storage(), key);
  const restored = await reopened.unlock(password);
  expect(restored.conversations[0].messages[0].content).toHaveLength(6 * 1024 * 1024);
  reopened.lock();
});

it('rejects a stale cross-window replacement without changing the newer ciphertext', async () => {
  const first = storage(), second = storage();
  await first.setItem(key, 'initial');
  expect(await second.getItem(key)).toBe('initial');
  await first.setItem(key, 'newer', 'initial');
  await expect(second.setItem(key, 'stale', 'initial')).rejects.toThrow('另一窗口改变');
  expect(await second.getItem(key)).toBe('newer');
});

it('checks cancellation inside the transaction before replacing ciphertext', async () => {
  const current = storage(); await current.setItem(key, 'initial');
  await expect(current.setItem(key, 'replacement', 'initial', () => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
  expect(await current.getItem(key)).toBe('initial');
});

it('allows only one simultaneous creation when Web Locks are unavailable', async () => {
  const first = storage(), second = storage();
  const results = await Promise.allSettled([first.setItem(key, 'first'), second.setItem(key, 'second')]);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  expect(['first', 'second']).toContain(await first.getItem(key));
});

it('rejects synchronous write errors without escaping the event handler or replacing data', async () => {
  const current = storage(); await current.setItem(key, 'initial');
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => { throw new DOMException('quota', 'QuotaExceededError'); });
  await expect(current.setItem(key, 'replacement', 'initial')).rejects.toThrow('无法更新');
  expect(await current.getItem(key)).toBe('initial');
});

it('reuses unchanged tasks and one shared image, and collects the image only after the last reference disappears', async () => {
  const { workImageFromBase64 } = await import('../workbenchImages');
  const image = workImageFromBase64('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'chart.png');
  const target = storage(), vault = new PrivateVault(target, key);
  const now = new Date().toISOString();
  const conversations = ['A', 'B'].map(id => ({ id, title: 'private-' + id, profileId: '', updatedAt: now,
    messages: [{ id, role: 'user' as const, content: id, createdAt: now, images: [image] }] }));
  await vault.unlock(password);
  const put = vi.spyOn(target, 'setItem');
  await vault.save({ ...data, conversations });
  expect(put.mock.calls.at(-1)![4]!.writes.size).toBe(3);
  expect(await target.getItem(key)).not.toMatch(/private-A|data:image|chart.png/);
  const oldIds = put.mock.calls.at(-1)![4]!.ids;
  conversations[0].title = 'changed';
  await vault.save({ ...data, conversations });
  expect(put.mock.calls.at(-1)![4]!.writes.size).toBe(1);
  await vault.save({ ...data, conversations: conversations.slice(1) });
  expect(put.mock.calls.at(-1)![4]!.writes.size).toBe(0);
  vault.lock();
  const reopened = new PrivateVault(storage(), key);
  const recovered = await reopened.unlock(password);
  expect(recovered.conversations[0].messages[0].images).toEqual([image]);
  await reopened.save(data);
  const remaining = put.mock.calls.at(-1)![4]!.ids.filter(id => oldIds.includes(id));
  await expect(target.readShards(key, (await target.getItem(key))!, remaining)).rejects.toThrow('缺少');
  reopened.lock();
});

it('rolls back staged writes and deletions when quota fails at the head, then retries the same version', async () => {
  const target = storage(), vault = new PrivateVault(target, key);
  await vault.unlock(password);
  const conversation = { id: 'task', title: 'original', profileId: '', updatedAt: new Date().toISOString(), messages: [] };
  const original = { ...data, conversations: [conversation] };
  await vault.save(original);
  const changed = { ...data, conversations: [{ ...conversation, title: 'replacement' }] };
  const before = await target.getItem(key);
  const originalPut = IDBObjectStore.prototype.put;
  let inserted = 0;
  const fail = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, row) {
    if (row.key === key) throw new DOMException('quota', 'QuotaExceededError');
    inserted++;
    return originalPut.call(this, row);
  });
  await expect(vault.save(changed)).rejects.toThrow('无法更新');
  expect(inserted).toBeGreaterThan(0);
  fail.mockRestore();
  expect(await target.getItem(key)).toBe(before);
  await expect(new PrivateVault(storage(), key).unlock(password)).resolves.toEqual(original);
  await vault.save(changed);
  await expect(new PrivateVault(storage(), key).unlock(password)).resolves.toEqual(changed);
});

it('keeps a recoverable prior until explicit replacement, and refuses stale writers across windows', async () => {
  const { prepareMigrationReplacement } = await import('../vaultBackup');
  const original = new PrivateVault(localStorage, key);
  await original.unlock(password); await original.save(data); original.lock();
  const prior = localStorage.getItem(key)!;
  const target = storage(), one = new PrivateVault(target, key), two = new PrivateVault(storage(), key);
  await one.unlock(password); await two.unlock(password);
  await one.save({ ...data, personalItems: [] });
  await expect(two.save(data)).rejects.toThrow('另一窗口');
  expect(await target.migrationCopy(key)).toBe(prior);
  await expect(prepareMigrationReplacement(prior, 'wrong-password', password)).rejects.toThrow('口令');
  const before = await target.getItem(key);
  const recovered = await prepareMigrationReplacement(prior, password, 'replacement-password');
  expect(await target.getItem(key)).toBe(before);
  await target.setItem(key, recovered.serialized, before);
  expect(await target.migrationAvailable(key)).toBe(false);
  await expect(new PrivateVault(storage(), key).unlock('replacement-password')).resolves.toEqual(data);
});

it('freezes queued versions and rewrites a removed shard if a later save references it again', async () => {
  const target = storage(), vault = new PrivateVault(target, key);
  await vault.unlock(password);
  const stable = { id: 'stable', title: 'keep', profileId: '', updatedAt: new Date().toISOString(), messages: [] };
  const draft: VaultData = { ...data, conversations: [stable] };
  await vault.save(draft);
  const remove = vault.save(data), restore = vault.save(draft);
  draft.conversations = [{ id: 'late', title: 'other', updatedAt: new Date().toISOString(), profileId: '', messages: [] }];
  await remove; await restore; vault.lock();
  await expect(new PrivateVault(storage(), key).unlock(password)).resolves.toEqual({ ...data, conversations: [stable] });
});

it('stores one encrypted Office original across copies and rewrites only edited metadata', async () => {
  const target = storage(), vault = new PrivateVault(target, key);
  await vault.unlock(password);
  const put = vi.spyOn(target, 'setItem');
  const { exportMarkdownTableXlsx } = await import('@/officeTasks/xlsx');
  const { encodeBase64 } = await import('../binaryBase64');
  const bytes = await exportMarkdownTableXlsx('| 编号 | 名称 |\n| --- | --- |\n| 001 | {{项目}} |', '本机');
  const template = { format: 'xlsx' as const, name: '本机.xlsx', bytes: bytes.length, source: encodeBase64(bytes) };
  const projects = ['A', 'B'].map(id => ({ id, kind: 'template' as const, updatedAt: new Date().toISOString(), title: id,
    template, content: JSON.stringify({ values: [], pictures: [], instructions: '' }), images: [] }));
  await vault.save({ ...data, editorProjects: projects });
  expect(put.mock.calls.at(-1)![4]!.writes.size).toBe(3);
  projects[0].content = JSON.stringify({ values: [['项目','已填']], pictures: [], instructions: '' });
  await vault.save({ ...data, editorProjects: projects });
  expect(put.mock.calls.at(-1)![4]!.writes.size).toBe(1);
  await vault.save({ ...data, editorProjects: projects.slice(0,1) });
  vault.lock();
  const reopened = new PrivateVault(storage(), key);
  expect((await reopened.unlock(password)).editorProjects).toEqual(projects.slice(0,1));
  reopened.lock();
});
