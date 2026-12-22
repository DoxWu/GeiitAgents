import 'fake-indexeddb/auto';
import { Blob as NodeBlob } from 'node:buffer';
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_PROFILE, fingerprint, type LocalIndex } from './core';
import { advanceJob, emptyIndex, omitFile, planJob, type IndexJob } from './indexJob';
import { commitIndex, commitStep, loadIndex, loadJob } from './storage';

const profile = { ...DEFAULT_PROFILE, dimensions: 2 };
const document = (n: number, text: string) => ({ id: 'id' + n, name: 'doc' + n + '.txt', text, bytes: text.length });
const entry = (n: number, length: number) => ({ document: document(n, 'x'.repeat(length)), ends: Array.from({ length }, (_, i) => i + 1) });
function task(index: LocalIndex, entries: IndexJob['entries']): IndexJob {
  return { version: 1, revision: crypto.randomUUID(), base: index.revision, kind: 'import', profile, fingerprint: fingerprint(profile),
    entries, published: 0, skipped: [], vectors: [] };
}
const worker = { embed: vi.fn(async (texts: string[]) => texts.map(() => [1, 0])) };
async function stored(index: LocalIndex, password?: string) {
  const restored = await loadJob(index, password);
  if (!restored || typeof restored === 'string') throw new Error('Expected readable progress');
  return restored;
}
async function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('geiit-local-knowledge-v1');
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('crypto', webcrypto); });
afterEach(async () => {
  const db = await database();
  const tx = db.transaction('index', 'readwrite'); tx.objectStore('index').clear();
  await new Promise<void>(resolve => { tx.oncomplete = () => { db.close(); resolve(); }; });
  vi.unstubAllGlobals();
});

it('resumes a large file after a published group without re-embedding either saved portion', async () => {
  const start = emptyIndex(profile);
  await commitIndex(start, null);
  const job = task(start, [...Array.from({ length: 5 }, (_, n) => entry(n, 1)), entry(5, 67)]);
  await commitStep(start.revision, null, { job });
  const first = await advanceJob(start, job, worker);
  await commitStep(start.revision, job.revision, first);
  const active = (await loadIndex())!;
  expect(active.documents).toHaveLength(5);
  expect((await stored(active)).entries.map(e => e.document.id)).toEqual(['id5']);
  let cursor = await stored(active);
  for (const length of [32, 64]) {
    const partial = await advanceJob(active, cursor, worker);
    await commitStep(active.revision, cursor.revision, partial);
    cursor = await stored(active);
    expect(cursor.vectors).toHaveLength(length);
    expect(await loadIndex()).toEqual(active);
  }
  const final = await advanceJob(active, cursor, worker);
  await commitStep(active.revision, cursor.revision, final);
  expect(await loadJob(final.index!)).toBeNull();
  expect(worker.embed.mock.calls.map(([texts]) => texts.length)).toEqual([5, 32, 32, 3]);
  expect(final.index!.chunks[0].vector).toBe(active.chunks[0].vector);
  expect((await loadIndex())?.chunks.map(c => c.text).join('')).toBe('x'.repeat(72));
});

it('never publishes a partial rebuild, and never accepts an old cursor or an unrelated replacement', async () => {
  const index = emptyIndex(profile);
  const entries = [entry(0, 34)];
  index.documents = [entries[0].document];
  index.chunks = [{ documentId: 'id0', start: 0, end: 34, text: index.documents[0].text, vector: [0, 1] }];
  const target = { ...profile, pooling: 'cls' as const };
  const job: IndexJob = { ...task(index, entries), kind: 'rebuild', profile: target, fingerprint: fingerprint(target) };
  await commitIndex(index, null);
  await commitStep(index.revision, null, { job });
  const step = await advanceJob(index, job, worker);
  await commitStep(index.revision, job.revision, step);
  await expect(commitStep(index.revision, job.revision, { job: null })).rejects.toThrow('另一个窗口');
  await expect(commitIndex(emptyIndex(profile), index.revision)).rejects.toThrow('另一个窗口');
  expect(await loadIndex()).toEqual(index);
  const current = await stored(index);
  const final = await advanceJob(index, current, worker);
  await commitStep(index.revision, current.revision, final);
  const rebuilt = await loadIndex();
  expect(rebuilt?.profile).toEqual(target);
  expect(rebuilt?.chunks).toHaveLength(34);
  expect(rebuilt?.chunks.every(c => c.vector[0] === 1)).toBe(true);
  expect(await loadJob(rebuilt!)).toBeNull();
});

it('protects the pending plan and vector blocks, isolates corruption and removes all job rows on discard', async () => {
  vi.stubGlobal('Blob', NodeBlob);
  const index = emptyIndex(profile), password = 'synthetic-local-only';
  const job = task(index, [entry(0, 40)]);
  await commitIndex(index, null, password);
  await expect(commitStep(index.revision, null, { job })).rejects.toThrow();
  await commitStep(index.revision, null, { job }, password);
  const partial = await advanceJob(index, job, worker);
  await commitStep(index.revision, job.revision, partial, password);
  const db = await database();
  const records = () => new Promise<unknown[]>(resolve => {
    const request = db.transaction('index').objectStore('index').getAll(); request.onsuccess = () => resolve(request.result);
  });
  const raw = await records();
  expect(raw).toHaveLength(4);
  expect(JSON.stringify(raw)).not.toMatch(/doc0|xxxxxxxx|Xenova|vectors|entries/);
  await expect(loadIndex()).rejects.toMatchObject({ name: 'LockedIndex' });
  const unlocked = (await loadIndex(password))!;
  expect((await stored(unlocked, password)).vectors).toHaveLength(32);
  const tx = db.transaction('index', 'readwrite'); tx.objectStore('index').delete(['job', 1]);
  expect(await loadJob(unlocked, password)).toBe(partial.job!.revision);
  await commitStep(index.revision, partial.job!.revision, { job: null }, password);
  expect(await records()).toHaveLength(1);
  expect((await loadIndex(password))?.revision).toBe(index.revision);
  db.close();
});

it('preflights each document independently, reserves actual chunks and leaves room after a failure', async () => {
  const index = emptyIndex(profile);
  const files = ['big.txt', 'ok.txt', 'broken.txt', 'ok.txt', 'last.txt'].map(name => ({ name, size: 2,
    arrayBuffer: async () => new TextEncoder().encode('ok').buffer }) as File);
  const plan = vi.fn().mockResolvedValueOnce(Array(2001).fill(1)).mockResolvedValueOnce([1, 2])
    .mockRejectedValueOnce(new Error('分词失败')).mockResolvedValue([2]);
  const job = await planJob(index, profile, { plan }, files, vi.fn(), () => false);
  expect(job?.entries.map(item => item.document.name)).toEqual(['ok.txt', 'last.txt']);
  expect(job?.skipped.join(' ')).toMatch(/big.txt.*2000.*broken.txt.*分词失败.*ok.txt.*相同内容/);
  expect(plan).toHaveBeenCalledTimes(4);
});

it('can omit only a failed file after a restart and preserve the surrounding vectors', async () => {
  const index = emptyIndex(profile);
  await commitIndex(index, null);
  const job = task(index, [entry(1, 3), entry(2, 7), entry(3, 25)]);
  await commitStep(index.revision, null, { job });
  const part = await advanceJob(index, job, worker);
  part.job!.vectors[10] = [0, 1];
  await commitStep(index.revision, job.revision, part);
  const cursor = await stored(index);
  const revised = omitFile(cursor, 1);
  await commitStep(index.revision, cursor.revision, revised);
  const resumed = await stored(index);
  expect(resumed.skipped[0]).toContain('doc2.txt');
  const final = await advanceJob(index, resumed, worker);
  expect(worker.embed.mock.calls.map(([items]) => items.length)).toEqual([32, 3]);
  expect(final.index?.documents.map(d => d.id)).toEqual(['id1', 'id3']);
  expect(final.index?.chunks[3]).toMatchObject({ documentId: 'id3', start: 0, vector: [0, 1] });
});
