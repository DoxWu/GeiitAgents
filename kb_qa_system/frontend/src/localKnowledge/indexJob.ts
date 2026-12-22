import { fingerprint, LIMITS, type Chunk, type EmbeddingProfile, type LocalDocument, type LocalIndex } from './core';
import { readLocalDocument } from './documentImport';
import type { LocalEmbeddingClient } from './client';

export const DOCUMENT_BATCH = 5;
const VECTOR_BATCH = 32;
interface Entry { document: LocalDocument; ends: number[] }
export interface IndexJob {
  version: 1; revision: string; base: string; kind: 'import' | 'rebuild';
  profile: EmbeddingProfile; fingerprint: string; entries: Entry[];
  published: number; skipped: string[]; vectors: number[][];
}
export interface Step { job: IndexJob | null; index?: LocalIndex; replacePlan?: true }
// The vector stream is always a prefix of the planned passages. Removing a file
// removes only its range; later completed vectors keep their original alignment.
export function omitFile(job: IndexJob, position: number): Step {
  if (job.kind !== 'import' || !job.entries[position]) throw new Error('只能从导入任务移除文件。');
  if (job.entries.length === 1) return { job: null };
  const entry = job.entries[position];
  const start = jobSize(job.entries.slice(0, position)).chunks;
  return { replacePlan: true, job: { ...job, revision: crypto.randomUUID(),
    entries: job.entries.filter((_, n) => n !== position),
    skipped: [...job.skipped, entry.document.name + '：已手动跳过'],
    vectors: job.vectors.slice(0, start).concat(job.vectors.slice(start + entry.ends.length)) } };
}
export function emptyIndex(profile: EmbeddingProfile): LocalIndex {
  return { version: 1, revision: crypto.randomUUID(), profile, fingerprint: fingerprint(profile),
    updatedAt: new Date().toISOString(), documents: [], chunks: [] };
}
export function jobSize(entries: Entry[]) {
  return { bytes: entries.reduce((n, entry) => n + entry.document.bytes, 0),
    chunks: entries.reduce((n, entry) => n + entry.ends.length, 0) };
}
// Planning uses the same tokenizer and prefix as inference. Only extracted text and offsets survive the selection.
export async function planJob(index: LocalIndex, profile: EmbeddingProfile, worker: Pick<LocalEmbeddingClient, 'plan'>,
  files: File[] | null, report: (message: string) => void, cancelled: () => boolean): Promise<IndexJob | null> {
  const sources = files ?? index.documents;
  const existing = files ? index.documents : [];
  const entries: Entry[] = [], skipped: string[] = [];
  let bytes = existing.reduce((n, d) => n + d.bytes, 0), chunks = files ? index.chunks.length : 0;
  for (const [n, source] of sources.entries()) {
    if (cancelled()) return null;
    report('预检 ' + (n + 1) + ' / ' + sources.length + ' · ' + source.name);
    try {
      if (existing.length + entries.length >= LIMITS.documents) throw new Error('已达到本机文档数量上限');
      const document = files ? await readLocalDocument(files[n]) : index.documents[n];
      if (cancelled()) return null;
      const duplicate = (d: LocalDocument) => d.name === document.name && d.text === document.text;
      if (files && (existing.some(duplicate) || entries.some(e => duplicate(e.document)))) throw new Error('已建立相同内容的索引');
      if (bytes + document.bytes > LIMITS.totalBytes) throw new Error('提取文本合计超过 10 MiB，请先移除部分文档');
      const ends = await worker.plan(document.text);
      if (cancelled()) return null;
      if (!ends.length || chunks + ends.length > LIMITS.chunks) throw new Error('片段总数超过 ' + LIMITS.chunks + '，请减少文件或调整模型配置');
      bytes += document.bytes; chunks += ends.length; entries.push({ document, ends });
    } catch (error) {
      if (cancelled()) return null;
      if (!files) throw error;
      skipped.push(source.name + '：' + (error instanceof Error ? error.message : '无法读取'));
    }
  }
  return { version: 1, revision: crypto.randomUUID(), base: index.revision, kind: files ? 'import' : 'rebuild',
    profile, fingerprint: fingerprint(profile), entries, published: 0, skipped, vectors: [] };
}

// A paused rebuild has a private vector stream. An import only keeps the unfinished group;
// old document/vector objects stay on the main thread and are shared with the next snapshot.
export async function advanceJob(index: LocalIndex, job: IndexJob, worker: Pick<LocalEmbeddingClient, 'embed'>): Promise<Step> {
  const importing = job.kind === 'import';
  if (job.base !== index.revision || job.fingerprint !== fingerprint(job.profile)
    || (importing && index.fingerprint !== job.fingerprint)) throw new Error('索引或模型已更改，请重新预检。');
  const group = importing ? job.entries.slice(0, DOCUMENT_BATCH) : job.entries;
  const total = jobSize(group).chunks;
  const passages: string[] = [], names: string[] = [];
  let skip = job.vectors.length;
  for (const { document, ends } of group) {
    if (skip >= ends.length) { skip -= ends.length; continue; }
    for (let i = skip; i < ends.length && passages.length < VECTOR_BATCH; i++) {
      names.push(document.name);
      passages.push(document.text.slice(ends[i - 1] ?? 0, ends[i]));
    }
    skip = 0;
    if (passages.length === VECTOR_BATCH) break;
  }
  const label = (importing ? '索引 · 已提交 ' + job.published + ' 份' : '重建索引') + ' · 本批已算 ' + job.vectors.length + '/' + total;
  const result = passages.length ? await worker.embed(passages, label, names) : [];
  if (!total || job.vectors.length > total || result.length !== passages.length) throw new Error('模型返回的向量数量不匹配，请重试。');
  const vectors = job.vectors.concat(result);
  const revision = crypto.randomUUID();
  if (vectors.length < total) return { job: { ...job, revision, vectors } };
  const chunks: Chunk[] = [];
  for (const { document, ends } of group) {
    ends.forEach((end, i) => {
      const start = ends[i - 1] ?? 0;
      chunks.push({ documentId: document.id, start, end, text: document.text.slice(start, end), vector: vectors[chunks.length] });
    });
  }
  const next = emptyIndex(job.profile);
  next.documents = (importing ? index.documents : []).concat(group.map(entry => entry.document));
  next.chunks = (importing ? index.chunks : []).concat(chunks);
  const entries = job.entries.slice(group.length);
  return { index: next, job: entries.length ? { ...job, revision, base: next.revision,
    entries, published: job.published + group.length, vectors: [] } : null };
}
