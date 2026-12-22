import type { LocalIndex } from './core';
import type { IndexJob, Step } from './indexJob';
import { decodeJob, encodeStep, jobRange, type Header } from './checkpoint';
const DB = 'geiit-local-knowledge-v1';
function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('index');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error('无法打开本地存储，请检查浏览器权限或磁盘空间。'));
  });
}
interface EncryptedIndex { protectedIndex: true; revision: string; data: ArrayBuffer }
export class LockedIndex extends Error { name = 'LockedIndex'; }
export async function loadIndex(password?: string): Promise<LocalIndex | null> {
  const value = await readRecord();
  if (value === null) return null;
  if (!('protectedIndex' in value)) return value;
  if (!password) throw new LockedIndex('本地索引已加密，请输入索引口令。');
  const { importBackup } = await import('./backup');
  const index = await importBackup(new Blob([value.data]), password);
  return { ...index, revision: value.revision };
}
async function readRecord(): Promise<LocalIndex | EncryptedIndex | null> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('index', 'readonly');
    const request = tx.objectStore('index').get('active');
    tx.oncomplete = () => { db.close(); resolve(request.result ?? null); };
    tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
async function readPending(withParts: boolean): Promise<{ head: Header | null; parts: unknown[] }> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('index', 'readonly');
    const store = tx.objectStore('index');
    const head = store.get('pending');
    const parts = withParts ? store.getAll(jobRange()) : null;
    tx.oncomplete = () => { db.close(); resolve({ head: head.result ?? null, parts: parts?.result ?? [] }); };
    tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
export async function loadJob(index: LocalIndex, password?: string): Promise<IndexJob | string | null> {
  const { head, parts } = await readPending(true);
  if (!head) return null;
  try { return await decodeJob(index, head, parts, password); }
  catch { return head.revision; } // A broken checkpoint must never prevent opening the completed index.
}
// A single transaction advances the cursor together with any newly searchable documents.
// Check both revisions: a paused rebuild can change without changing the active index.
async function commit(index: LocalIndex | null | undefined, expected: string | null, password: string | undefined,
  removeProtection: boolean, previous: string | null, job: IndexJob | null, replacePlan = false): Promise<void> {
  let record: LocalIndex | EncryptedIndex | null | undefined = index;
  if (index && password) {
    const { exportBackup } = await import('./backup');
    const data = await (await exportBackup(index, password)).arrayBuffer();
    record = { protectedIndex: true, revision: index.revision, data };
  }
  const before = job?.vectors.length && !replacePlan ? (await readPending(false)).head : null;
  if (before && before.revision !== previous) throw new Error('另一个窗口已更新任务，请重新进入。');
  if (job && job.base !== (index?.revision ?? expected)) throw new Error('索引和进度版本不一致。');
  const encoded = job ? await encodeStep(job, before, password) : null;
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('index', 'readwrite');
    const store = tx.objectStore('index');
    let conflict = false;
    const active = store.get('active');
    const pending = store.get('pending');
    pending.onsuccess = () => {
      if ((active.result?.revision ?? null) !== expected || (pending.result?.revision ?? null) !== previous
        || (active.result?.protectedIndex && !password && !removeProtection)
        || (encoded && !!active.result?.protectedIndex !== !!password)) {
        conflict = true; tx.abort(); return;
      }
      if (record) store.put(record, 'active'); else if (record === null) store.delete('active');
      if (!before) store.delete(jobRange());
      if (encoded) {
        store.put(encoded.part, encoded.key); store.put(encoded.head, 'pending');
      } else store.delete('pending');
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onabort = tx.onerror = () => { db.close(); reject(new Error(conflict ? '本地库已被另一个窗口修改或有待处理进度，请重新进入后重试。' : '本地存储失败，原索引已保留。请检查磁盘配额。')); };
  });
}
export function commitIndex(index: LocalIndex | null, expected: string | null, password?: string, removeProtection = false, discard: string | null = null) {
  return commit(index, expected, password, removeProtection, discard, null);
}
export function commitStep(expected: string, previous: string | null, step: Step, password?: string) {
  return commit(step.index, expected, password, false, previous, step.job, step.replacePlan);
}
export { MODEL_CACHE } from './core';
export const SESSION_LOCK = 'geiit-local-knowledge-session-v1';
