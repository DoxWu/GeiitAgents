import type { StoredReferenceDocument, VaultData } from '@/types/workbench';
import type { VaultStorage } from './privateVaultStorage';
import { decodeBase64, encodeBase64 } from './binaryBase64';
import { MAX_VAULT_SNAPSHOT_BYTES } from './workbenchCapacity';

const encoder = new TextEncoder(), decoder = new TextDecoder('utf-8', { fatal: true });
const split = new Set(['conversations', 'taskRuns', 'imageTasks', 'artifacts', 'editorProjects', 'organizerRuns',
  'personalItems', 'fileEditVersions', 'workflows']);
const maxParts = 20_000;
const tooLarge = () => new Error('本机工作台数据超过 192 MiB 快照上限，请导出备份后清理历史。');
interface Manifest { fields: [string, string | string[]][]; images: string[]; templates?: string[] }
// Plaintext lookup is session-local, just like the unlocked data. Only random
// object IDs and authenticated ciphertext enter IndexedDB; no filenames/hashes.
export type ShardCache = Map<string, { id: string; bytes: number }>;
const referenceText = new WeakMap<StoredReferenceDocument, string>();

function serializeReference(doc: StoredReferenceDocument): string {
  const previous = referenceText.get(doc);
  if (previous) return previous;
  const text = JSON.stringify(doc);
  if (Object.isFrozen(doc) && (!doc.location || (Object.isFrozen(doc.location) && Object.isFrozen(doc.location.starts)))) {
    referenceText.set(doc, text);
  }
  return text;
}

/** Freeze before the first await. Large data URLs are already immutable: keep
 * references instead of serializing, copying or hashing their bytes on every edit. */
export function freezeShards(data: VaultData, previous: ShardCache) {
  const manifest: Manifest = { fields: [], images: [] }, parts: ShardCache = new Map();
  const add = (value: string) => {
    const item = parts.get(value) ?? previous.get(value) ?? { id: crypto.randomUUID(), bytes: 0 };
    parts.set(value, item);
    return item.id;
  };
  function field(value: unknown) {
    return add(JSON.stringify(value, function (key, child) {
      // Keep an immutable Office original in a separate shard across keystrokes
      // and duplicated projects. The manifest field is optional for older vaults.
      if (key === 'source' && typeof child === 'string' && child.startsWith('UEsD') && ['docx','pptx','xlsx'].includes(this.format) && Number.isInteger(this.bytes)) {
        const id = add(child), templates = manifest.templates ??= [];
        if (!templates.includes(id)) templates.push(id);
        return { vaultTemplateId: id };
      }
      if (key !== 'dataUrl' || !this.mimeType || typeof child !== 'string' || !child.startsWith('data:image/')) return child;
      const first = !parts.has(child), id = add(child);
      if (first) manifest.images.push(id);
      return { vaultAssetId: id };
    }));
  }
  for (const [name, value] of Object.entries(data)) {
    if (name === 'referenceDocuments' && Array.isArray(value)) {
      manifest.fields.push([name, value.map(doc => add(serializeReference(doc)))]);
    } else if (value !== undefined) manifest.fields.push([name, split.has(name) && Array.isArray(value) ? value.map(field) : field(value)]);
  }
  return { manifest, parts };
}

function aad(vault: string, id: string) {
  return encoder.encode(JSON.stringify(['geiit-private-workbench-v2', vault, id]));
}
async function seal(key: CryptoKey, vault: string, id: string, bytes: Uint8Array) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(vault, id) }, key, bytes);
  const packed = new Uint8Array(12 + encrypted.byteLength);
  packed.set(iv); packed.set(new Uint8Array(encrypted), 12);
  return packed;
}
async function open(key: CryptoKey, vault: string, id: string, packed: Uint8Array) {
  const iv = packed.subarray(0, 12);
  const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(vault, id) }, key, packed.subarray(12));
  return decoder.decode(bytes);
}

export async function sealShards(snapshot: ReturnType<typeof freezeShards>, current: ShardCache, key: CryptoKey,
  salt: Uint8Array, vault: string, guard: () => void) {
  const { manifest, parts } = snapshot;
  const writes = new Map<string, Uint8Array>(), ids: string[] = [];
  let total = 0;
  if (parts.size > maxParts) throw tooLarge();
  for (const [value, item] of parts) {
    guard();
    ids.push(item.id);
    // Compare to the last *committed* version: a queued save might remove a
    // reused part between freezing this snapshot and reaching the write lock.
    if (current.get(value)?.id !== item.id) {
      if (value.length > MAX_VAULT_SNAPSHOT_BYTES - total) throw tooLarge();
      const bytes = encoder.encode(value);
      item.bytes = bytes.byteLength;
      if (total + item.bytes > MAX_VAULT_SNAPSHOT_BYTES) throw tooLarge();
      writes.set(item.id, await seal(key, vault, item.id, bytes));
    }
    total += item.bytes;
    if (total > MAX_VAULT_SNAPSHOT_BYTES) throw tooLarge();
  }
  const index = encoder.encode(JSON.stringify(manifest));
  if (index.byteLength > 4 * 1024 * 1024) throw tooLarge();
  const ciphertext = await seal(key, vault, 'manifest', index);
  return { serialized: JSON.stringify({ version: 2, salt: encodeBase64(salt), ciphertext: encodeBase64(ciphertext) }), ids, writes };
}

export async function readShards(storage: VaultStorage, vault: string, stored: string, ciphertext: string, key: CryptoKey, guard: () => void) {
  if (!storage.readShards || ciphertext.length > 6 * 1024 * 1024) throw new Error();
  const manifest: Manifest = JSON.parse(await open(key, vault, 'manifest', decodeBase64(ciphertext)));
  const ids = [...new Set([...manifest.images, ...(manifest.templates ?? []), ...manifest.fields.flatMap(([, ref]) => ref)])];
  if (ids.length > maxParts || ids.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) throw new Error();
  const parts: ShardCache = new Map(), contents = new Map<string, string>();
  let total = 0;
  for (let i = 0; i < ids.length; i += 32) {
    guard();
    const group = ids.slice(i, i + 32);
    const chunks = await storage.readShards(vault, stored, group);
    for (const [j, id] of group.entries()) {
      guard();
      const bytes = chunks[j].byteLength - 28;
      total += bytes;
      if (bytes < 1 || total > MAX_VAULT_SNAPSHOT_BYTES) throw new Error();
      const value = await open(key, vault, id, chunks[j]);
      contents.set(id, value); parts.set(value, { id, bytes });
    }
  }
  const images = new Set(manifest.images), templates = new Set(manifest.templates);
  function field(id: string) {
    return JSON.parse(contents.get(id)!, function (name, child) {
      if (name === 'source' && child?.vaultTemplateId) {
        const original = contents.get(child.vaultTemplateId);
        if (!templates.has(child.vaultTemplateId) || !original?.startsWith('UEsD')) throw new Error();
        return original;
      }
      if (name !== 'dataUrl' || !this.mimeType || !child?.vaultAssetId) return child;
      const image = contents.get(child.vaultAssetId);
      if (!images.has(child.vaultAssetId) || !image?.startsWith('data:image/')) throw new Error();
      return image;
    });
  }
  const data = Object.fromEntries(manifest.fields.map(([name, ref]) => [name, Array.isArray(ref) ? ref.map(field) : field(ref)])) as VaultData;
  return { data, parts };
}
