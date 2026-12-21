export interface ShardCommit {
  ids: string[];
  writes: Map<string, Uint8Array>;
  retainLegacy: boolean;
}
export interface VaultStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string, expected?: string | null, guard?: () => void, shards?: ShardCommit): void | Promise<void>;
  readShards?(key: string, expected: string, ids: string[]): Promise<Uint8Array[]>;
  migrationCopy?(key: string): Promise<string | null>;
  close?: () => void;
}

const DATABASE = 'geiit-private-vault-v1';
const STORE = 'vaults';
const MARKER = 'geiit-indexeddb-v1:';
export const VAULT_CHANGE_CHANNEL = 'geiit-private-vault-change-v1';
export const VAULT_WINDOW_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : Math.random().toString(36).slice(2);

interface VaultRow { key: string; value: string; parts?: string[] }

function localValue(key: string): string | null {
  const value = localStorage.getItem(key);
  if (value?.startsWith(MARKER)) throw new Error('本机密钥库需要较新版本或可用的本机存储，请升级应用或使用加密备份恢复。');
  return value;
}

export class IndexedDbVaultStorage implements VaultStorage {
  private database: Promise<IDBDatabase> | null = null;
  private channel: BroadcastChannel | null = null;

  constructor(private readonly factory: IDBFactory = indexedDB) {}

  private open(): Promise<IDBDatabase> {
    if (!this.database) this.database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(DATABASE, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key' });
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); this.database = null; };
        resolve(db);
      };
      request.onerror = () => reject(new Error('无法打开本机加密存储。'));
      request.onblocked = () => reject(new Error('本机加密存储正被其他窗口占用，请关闭旧版本窗口后重试。'));
    }).catch(error => { this.database = null; throw error; });
    return this.database;
  }

  async getItem(key: string): Promise<string | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(key) as IDBRequest<VaultRow | undefined>;
      request.onsuccess = () => {
        try { resolve(request.result?.value ?? localValue(key)); }
        catch (error) { reject(error); }
      };
      request.onerror = () => reject(new Error('无法读取本机加密存储。'));
    });
  }

  async readShards(key: string, expected: string, ids: string[]): Promise<Uint8Array[]> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly'), store = tx.objectStore(STORE);
      const head = store.get(key);
      const parts = ids.map(id => store.get([key, 'part', id]));
      tx.oncomplete = () => {
        if (head.result?.value !== expected) return reject(new Error('密钥库已在另一窗口更新，请重新解锁。'));
        if (parts.some(p => !p.result?.value)) return reject(new Error('密钥库缺少数据分片。'));
        resolve(parts.map(p => new Uint8Array(p.result.value)));
      };
      tx.onabort = () => reject(new Error('无法读取本机加密分片。'));
    });
  }

  async migrationCopy(key: string): Promise<string | null> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get([key, 'before-migration']);
      tx.oncomplete = () => resolve(request.result?.value ?? null);
      tx.onabort = () => reject(new Error('无法读取迁移副本。'));
    });
  }

  async migrationAvailable(key: string, discardIfCurrent?: () => boolean): Promise<boolean> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, discardIfCurrent ? 'readwrite' : 'readonly'), store = tx.objectStore(STORE);
      const id = [key, 'before-migration'], request = store.count(id);
      if (discardIfCurrent) request.onsuccess = () => {
        if (!discardIfCurrent()) { tx.abort(); return; }
        store.delete(id);
      };
      tx.oncomplete = () => resolve(!discardIfCurrent && request.result > 0);
      tx.onabort = () => reject(new Error('迁移副本已改变或无法访问，请重新检查。'));
    });
  }

  async setItem(key: string, value: string, expected: string | null = null, guard?: () => void, shards?: ShardCommit): Promise<void> {
    const db = await this.open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const request = tx.objectStore(STORE).get(key) as IDBRequest<VaultRow | undefined>;
      let conflict = false;
      request.onsuccess = () => {
        let current: string | null;
        try { guard?.(); current = request.result?.value ?? localValue(key); }
        catch (error) { conflict = true; tx.abort(); reject(error); return; }
        if (current !== expected) { conflict = true; tx.abort(); reject(new Error('本机密钥库已在另一窗口改变，请重新解锁。')); return; }
        try {
          const store = tx.objectStore(STORE), next = new Set(shards?.ids);
          // Publish a head and its objects atomically. An aborted transaction
          // also undoes deletions, including the optional migration copy.
          for (const id of request.result?.parts ?? []) if (!next.has(id)) store.delete([key, 'part', id]);
          if (!shards) store.delete([key, 'before-migration']);
          if (shards?.retainLegacy && current) store.put({ key: [key, 'before-migration'], value: current });
          for (const [id, bytes] of shards?.writes ?? []) store.put({ key: [key, 'part', id], value: bytes });
          store.put({ key, value, parts: shards?.ids } satisfies VaultRow);
        }
        catch { conflict = true; tx.abort(); reject(new Error('无法更新本机加密存储。')); }
      };
      request.onerror = () => { conflict = true; tx.abort(); reject(new Error('无法更新本机加密存储。')); };
      tx.oncomplete = () => resolve();
      tx.onabort = () => { if (!conflict) reject(new Error('无法更新本机加密存储。')); };
      tx.onerror = () => { if (!conflict) reject(new Error('无法更新本机加密存储。')); };
    });
    this.updateLegacyMarker(key, expected);
    try {
      this.channel ??= typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(VAULT_CHANGE_CHANNEL);
      this.channel?.postMessage({ key, source: VAULT_WINDOW_ID });
    } catch { /* IndexedDB remains authoritative when notifications are unavailable. */ }
  }

  private updateLegacyMarker(key: string, expected: string | null) {
    let previous: string | null;
    try { previous = localStorage.getItem(key); } catch { return; }
    if (previous !== expected && !(previous?.startsWith(MARKER))) return;
    try {
      localStorage.setItem(key, MARKER + DATABASE);
    } catch {
      // The encrypted IndexedDB write already succeeded; quota may prevent the
      // legacy marker. Current clients always read IndexedDB first.
    }
  }

  async exists(key: string): Promise<boolean> { return (await this.getItem(key)) !== null; }

  close() {
    this.database?.then(db => db.close()).catch(() => {});
    this.database = null;
    this.channel?.close();
    this.channel = null;
  }
}

export function createVaultStorage(): VaultStorage {
  if (typeof indexedDB !== 'undefined') return new IndexedDbVaultStorage();
  return window.localStorage;
}

export async function hasStoredVault(key: string): Promise<boolean> {
  const storage = createVaultStorage();
  try {
    if ('exists' in storage && typeof storage.exists === 'function') return await storage.exists(key);
    return (await storage.getItem(key)) !== null;
  } finally { storage.close?.(); }
}
