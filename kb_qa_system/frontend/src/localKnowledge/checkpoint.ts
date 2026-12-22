import { fingerprint, LIMITS, LOCAL_DOCUMENT_EXTENSION, validateProfile, type LocalIndex } from './core';
import { DOCUMENT_BATCH, jobSize, type IndexJob } from './indexJob';

// The header is only a compare-and-swap token and encryption metadata. Text, model
// configuration, warnings and vectors all use the index's protection setting.
export interface Header { revision: string; plan: string; base: string; count: number; salt?: Uint8Array<ArrayBuffer> }
interface EncryptedPart { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer }
const encoder = new TextEncoder();
const context = (head: Header, offset: number) => encoder.encode('geiit-local-job:1:' + head.base + ':' + head.plan + ':' + offset);
export const jobRange = () => IDBKeyRange.bound(['job', 0], ['job', Infinity]);
export async function encodeStep(job: IndexJob, before: Header | null, password?: string) {
  const append = !!before;
  if (before && (before.base !== job.base || before.count >= job.vectors.length)) throw new Error('本机进度不一致，请重新进入。');
  const offset = before?.count ?? 0;
  const head: Header = { revision: job.revision, base: job.base, plan: before?.plan ?? job.revision, count: job.vectors.length };
  let part: unknown = append ? job.vectors.slice(offset) : job;
  if (password) {
    const { deriveLocalKey } = await import('./backup');
    const salt = before?.salt ?? crypto.getRandomValues(new Uint8Array(16));
    head.salt = salt;
    const key = await deriveLocalKey(password, salt);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(head, append ? offset + 1 : 0) },
      key, encoder.encode(JSON.stringify(part)));
    part = { iv, data };
  }
  return { head, part, key: ['job', append ? offset + 1 : 0] };
}
export async function decodeJob(index: LocalIndex, head: Header, parts: unknown[], password?: string) {
  if (!!password !== !!head.salt || head.base !== index.revision || !parts.length || parts.length > LIMITS.chunks) throw new Error('本机进度与索引不一致。');
  const key = password ? await (await import('./backup')).deriveLocalKey(password, head.salt!) : null;
  async function unpack(part: unknown, offset: number) {
    if (!key) return part;
    const { iv, data } = part as EncryptedPart;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: context(head, offset) }, key, data);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  }
  const job: IndexJob = await unpack(parts[0], 0);
  if (job.revision !== head.plan || job.base !== head.base || !Array.isArray(job.vectors)) throw new Error('本机进度已变化。');
  for (const part of parts.slice(1)) {
    const block = await unpack(part, job.vectors.length + 1);
    if (!Array.isArray(block) || block.length + job.vectors.length > LIMITS.chunks) throw new Error('片段进度无效。');
    job.vectors.push(...block);
  }
  if (job.vectors.length !== head.count) throw new Error('部分进度缺失。');
  job.revision = head.revision;
  return checkJob(index, job);
}

function checkJob(index: LocalIndex, job: IndexJob) {
  function invalid(): never { throw new Error('待建任务与当前索引不兼容。'); }
  const importing = job.kind === 'import';
  const profile = validateProfile(job.profile);
  if (job.version !== 1 || (!importing && job.kind !== 'rebuild') || job.fingerprint !== fingerprint(profile)
    || (importing && job.fingerprint !== index.fingerprint) || !Number.isInteger(job.published) || job.published < 0
    || job.published > index.documents.length || !Array.isArray(job.entries) || !job.entries.length
    || !Array.isArray(job.skipped) || job.skipped.some(message => typeof message !== 'string')
    || (importing ? index.documents.length + job.entries.length > LIMITS.documents : index.documents.length !== job.entries.length)) invalid();
  const ids = new Set(importing ? index.documents.map(d => d.id) : []);
  for (const [n, { document: doc, ends }] of job.entries.entries()) {
    if (typeof doc.id !== 'string' || !doc.id || ids.has(doc.id) || typeof doc.name !== 'string'
      || !LOCAL_DOCUMENT_EXTENSION.test(doc.name) || /[\\/]/.test(doc.name) || doc.name.length > 255
      || (doc.importWarnings !== undefined && (!Array.isArray(doc.importWarnings) || doc.importWarnings.some(w => typeof w !== 'string')))
      || typeof doc.text !== 'string' || !doc.text.trim() || doc.text.includes('\0')
      || doc.bytes !== encoder.encode(doc.text).byteLength || doc.bytes > LIMITS.fileBytes
      || !Array.isArray(ends) || ends.at(-1) !== doc.text.length || ends.some((end, i) => !Number.isInteger(end) || end <= (ends[i - 1] ?? 0))) invalid();
    ids.add(doc.id);
    if (!importing) {
      const source = index.documents[n];
      if (source.id !== doc.id || source.text !== doc.text) invalid();
      job.entries[n].document = source;
    }
  }
  const { bytes, chunks } = jobSize(job.entries);
  if (bytes + (importing ? index.documents.reduce((sum, d) => sum + d.bytes, 0) : 0) > LIMITS.totalBytes
    || chunks + (importing ? index.chunks.length : 0) > LIMITS.chunks
    || job.vectors.length > (importing ? jobSize(job.entries.slice(0, DOCUMENT_BATCH)).chunks : chunks)) invalid();
  for (const vector of job.vectors) {
    if (!Array.isArray(vector) || vector.length !== profile.dimensions || vector.some(v => !Number.isFinite(v))
      || Math.abs(vector.reduce((sum, v) => sum + v * v, 0) - 1) > 0.01) invalid();
  }
  return { ...job, profile };
}
