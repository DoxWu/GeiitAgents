import type { LocalIndex } from './core';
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
// A single transaction swaps the full index only when the expected version is still active.
export async function commitIndex(index: LocalIndex | null, expected: string | null, password?: string, removeProtection = false): Promise<void> {
  let record: LocalIndex | EncryptedIndex | null = index;
  if (index && password) {
    const { exportBackup } = await import('./backup');
    const data = await (await exportBackup(index, password)).arrayBuffer();
    record = { protectedIndex: true, revision: index.revision, data };
  }
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('index', 'readwrite');
    const store = tx.objectStore('index');
    let conflict = false;
    const request = store.get('active');
    request.onsuccess = () => {
      if ((request.result?.revision ?? null) !== expected) { conflict = true; tx.abort(); return; }
      if (request.result?.protectedIndex && !password && !removeProtection) { conflict = true; tx.abort(); return; }
      if (record) store.put(record, 'active'); else store.delete('active');
    };
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onabort = tx.onerror = () => { db.close(); reject(new Error(conflict ? '本地库已被另一个窗口修改，请重新进入后重试。' : '本地存储失败，原索引已保留。请检查磁盘配额。')); };
  });
}
export const MODEL_CACHE = 'geiit-local-models-v1';
export const SESSION_LOCK = 'geiit-local-knowledge-session-v1';
