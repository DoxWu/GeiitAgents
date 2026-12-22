// Test-only helpers. Observe the authoritative ciphertext, never the legacy marker.
const vaultKey = 'geiit.workbench.encrypted.v1';
async function accessVault(page, operation, value, key = vaultKey) {
  return page.evaluate(async ({ operation, value, key }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('geiit-private-vault-v1', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('vaults', { keyPath: 'key' });
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      let row;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('vaults', operation === 'get' ? 'readonly' : 'readwrite');
        const store = tx.objectStore('vaults');
        const request = store.get(key);
        request.onsuccess = () => {
          row = request.result;
          if (operation === 'get') return;
          // Stale-writer tests modify only whitespace in an existing head.
          if (operation === 'put' && row?.value?.trim() === value.trim()) {
            store.put({ ...row, value }); return;
          }
          for (const id of row?.parts ?? []) store.delete([key, 'part', id]);
          store.delete([key, 'before-migration']);
          if (operation === 'put') store.put({ key, value }); else store.delete(key);
        };
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
      });
      if (operation === 'get') {
        const stored = row?.value ?? localStorage.getItem(key);
        if (stored?.startsWith('geiit-indexeddb-v1:')) throw new Error('QA expected ciphertext, found only a legacy marker');
        return stored;
      }
      if (operation === 'delete') localStorage.removeItem(key);
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('geiit-private-vault-change-v1');
        channel.postMessage({ key, source: 'external-qa-window' }); channel.close();
      }
      return null;
    } finally { db.close(); }
  }, { operation, value, key });
}
export const readVaultCiphertext = (page, key) => accessVault(page, 'get', undefined, key);
export const writeVaultCiphertext = (page, value, key) => accessVault(page, 'put', value, key);
export const removeVaultCiphertext = (page, key) => accessVault(page, 'delete', undefined, key);

export async function setVaultWriteFailure(page, fail) {
  await page.evaluate(fail => {
    if (!window.__qaVaultPutInstalled) {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (row, ...args) {
        if (this.name === 'vaults' && row?.key === 'geiit.workbench.encrypted.v1' && window.__qaFailVault)
          throw new DOMException('Synthetic IndexedDB quota', 'QuotaExceededError');
        return put.call(this, row, ...args);
      };
      window.__qaVaultPutInstalled = true;
    }
    window.__qaFailVault = fail;
  }, fail);
}

// For disposable test profiles only. Verify the saved fixture with its known
// test password independently from the application reader. Never log contents.
export async function readFixtureSnapshot(page, password, raw, key = vaultKey) {
  return page.evaluate(async ({ password, raw, key }) => {
    const envelope = JSON.parse(raw), encoder = new TextEncoder(), decoder = new TextDecoder();
    const decode = value => Uint8Array.from(atob(value), c => c.charCodeAt(0));
    const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
    const secret = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: decode(envelope.salt), iterations: 600000, hash: 'SHA-256' }, material,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const open = async (iv, bytes, context) => decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, secret, bytes));
    if (envelope.version === 1) return JSON.parse(await open(decode(envelope.iv), decode(envelope.ciphertext), 'geiit-private-workbench-v1'));
    if (envelope.version !== 2) throw new Error('Unknown fixture version');
    const part = (bytes, id) => open(bytes.slice(0, 12), bytes.slice(12), JSON.stringify(['geiit-private-workbench-v2', key, id]));
    const index = JSON.parse(await part(decode(envelope.ciphertext), 'manifest'));
    const ids = [...new Set([...index.images, ...(index.templates ?? []), ...index.fields.flatMap(([, ids]) => ids)])];
    const rows = window.__qaFault?.candidate === raw ? await window.__qaFault.pendingParts : await new Promise((resolve, reject) => {
      const request = indexedDB.open('geiit-private-vault-v1', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result, tx = db.transaction('vaults'), store = tx.objectStore('vaults');
        const head = store.get(key), entries = ids.map(id => store.get([key, 'part', id]));
        tx.oncomplete = () => {
          db.close();
          if (head.result.value !== raw) return reject(new Error('Fixture was changed during verification'));
          resolve(entries.map(entry => entry.result));
        };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
    const values = new Map();
    for (const row of rows) values.set(row.key[2], await part(row.value, row.key[2]));
    const read = id => JSON.parse(values.get(id), (name, value) => name === 'source' && value?.vaultTemplateId ? values.get(value.vaultTemplateId)
      : name === 'dataUrl' && value?.vaultAssetId ? values.get(value.vaultAssetId) : value);
    return Object.fromEntries(index.fields.map(([name, ref]) => [name, Array.isArray(ref) ? ref.map(read) : read(ref)]));
  }, { password, raw, key });
}
