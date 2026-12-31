import type { LocalDocument, ReferenceLocation, StoredReferenceDocument } from '@/types/workbench';
import { base64ByteLength, decodeBase64, encodeBase64 } from './binaryBase64';

export const MAX_REFERENCES = 100;
export const MAX_REFERENCE_CHARS = 2 * 1024 * 1024;
export const READER_CHUNK = 40000;
export interface ReferenceChange {
  location?: ReferenceLocation;
  original?: string;
  replace?: { id: string; updatedAt: string };
}
export type ReferenceRange = { start: number; end: number };
type TextSource = Pick<LocalDocument, 'content' | 'location'>;

// A task gets only its chosen text. Keep the original and the full document
// outside the task object, including in the draft and workflow input paths.
export function referenceExcerpt(doc: LocalDocument, range: ReferenceRange) {
  return '【' + doc.name + ' · ' + describeRange(doc, range) + '】\n' + doc.content.slice(range.start, range.end);
}

export function referenceSnapshot(doc: StoredReferenceDocument): LocalDocument {
  const { id, updatedAt, name, content, location } = doc;
  return { name, content, location, snapshot: { id, updatedAt } };
}

// Store revisions are replaced, never edited in place. Only frozen revisions
// can safely reuse their serialized shard between unrelated draft writes.
export function freezeReference(doc: StoredReferenceDocument) {
  if (doc.location) { Object.freeze(doc.location.starts); Object.freeze(doc.location); }
  return Object.freeze(doc);
}

export async function openReference(file: File): Promise<LocalDocument> {
  const { readLocalDocument } = await import('@/localKnowledge/documentImport');
  const doc = await readLocalDocument(file, 'read');
  return { name: doc.name, content: doc.text, location: doc.location, file, warnings: doc.importWarnings };
}

export function validateReferenceDocuments(value: unknown): asserts value is StoredReferenceDocument[] {
  const invalid = () => { throw new Error('资料库快照无效或超过容量，请检查材料及原件。'); };
  if (!Array.isArray(value) || value.length > MAX_REFERENCES) return invalid();
  const ids = new Set<string>();
  for (const doc of value) {
    if (!doc || Object.keys(doc).some(k => !['id', 'name', 'content', 'location', 'original', 'createdAt', 'updatedAt'].includes(k))
      || typeof doc.id !== 'string' || !doc.id || doc.id.length > 200 || doc.id.includes('\0') || ids.has(doc.id)
      || typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 255 || doc.name.includes('\0')
      || typeof doc.content !== 'string' || !doc.content.trim() || doc.content.length > MAX_REFERENCE_CHARS || doc.content.includes('\0')
      || ![doc.createdAt, doc.updatedAt].every(x => typeof x === 'string' && x.length <= 40 && Number.isFinite(Date.parse(x)))) invalid();
    ids.add(doc.id);
    if (doc.location !== undefined) {
      const loc = doc.location;
      if (!loc || Object.keys(loc).some(k => !['kind', 'starts'].includes(k)) || !['page', 'slide'].includes(loc.kind)
        || !Array.isArray(loc.starts) || loc.starts.length > (loc.kind === 'slide' ? 120 : 1000) || loc.starts[0] !== 0
        || loc.starts.some((x: number, i: number) => !Number.isSafeInteger(x) || x >= doc.content.length || safeBreak(doc.content, x) !== x
          || (i > 0 && x <= loc.starts[i - 1]))) invalid();
    }
    if (doc.original !== undefined) {
      if (typeof doc.original !== 'string' || !doc.original || doc.original.length > 13333336
        || !/\.(?:pdf|docx|pptx|md|markdown|txt)$/i.test(doc.name) || /[\\/:*?"<>|]/.test(doc.name) || Array.from(String(doc.name)).some(ch => ch.charCodeAt(0) < 32)) invalid();
      const length = base64ByteLength(doc.original);
      const max = /\.pdf$/i.test(doc.name) ? 10_000_000 : /\.pptx$/i.test(doc.name) ? 5_000_000 : /\.docx$/i.test(doc.name) ? 2_000_000 : 2 * 1024 * 1024;
      if (length > max || !length) invalid();
    }
  }
}

export async function saveOriginal(file: File): Promise<string> {
  if (!file.size || file.size > 10_000_000) throw new Error('原件为空或超过可保存大小。');
  return encodeBase64(new Uint8Array(await file.arrayBuffer()));
}

export function downloadOriginal(doc: StoredReferenceDocument) {
  if (!doc.original) throw new Error('该快照没有保存原件。');
  validateReferenceDocuments([doc]);
  const url = URL.createObjectURL(new Blob([decodeBase64(doc.original)], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = doc.name;
  document.body.append(a);
  try { a.click(); }
  finally { a.remove(); setTimeout(() => URL.revokeObjectURL(url), 30000); }
}

// Offsets are UTF-16 indices, the same units as the editor and task budgets.
export function safeBreak(content: string, boundary: number) {
  const pos = Math.max(0, Math.min(content.length, boundary));
  const char = content.charCodeAt(pos);
  const previous = content.charCodeAt(pos - 1);
  return char >= 0xdc00 && char <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff ? pos - 1 : pos;
}

export function unitAt(starts: number[], pos: number) {
  let low = 0, high = starts.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle] <= pos) low = middle; else high = middle;
  }
  return low;
}

export function describeRange(doc: TextSource, { start, end }: ReferenceRange): string {
  const last = Math.max(start, end - 1);
  const loc = doc.location;
  let first = 1, final = 1;
  if (loc) {
    first += unitAt(loc.starts, start);
    final += unitAt(loc.starts, last);
  } else {
    const breakPattern = /\r?\n(?:[ \t]*\r?\n)+/g;
    const text = doc.content.slice(0, last);
    let match;
    while ((match = breakPattern.exec(text))) {
      if (match.index === 0) continue;
      if (breakPattern.lastIndex <= start) first++;
      final++;
    }
  }
  const number = first === final ? String(first) : first + '–' + final;
  const unit = loc?.kind === 'slide' ? '幻灯片 ' + number : '第 ' + number + (loc ? ' 页' : ' 段');
  return unit + ' · 字符 ' + (start + 1) + '–' + end;
}

export function readingRanges(doc: TextSource): ReferenceRange[] {
  const starts = doc.location?.starts ?? [0], ranges: ReferenceRange[] = [];
  for (let i = 0; i < starts.length; i++) {
    const limit = starts[i + 1] ?? doc.content.length;
    let start = starts[i];
    while (start < limit) {
      let end = Math.min(start + READER_CHUNK, limit);
      if (end < limit) {
        const split = doc.content.lastIndexOf('\n', end - 1);
        if (split > start + READER_CHUNK * 0.75) end = split + 1;
        end = safeBreak(doc.content, end);
      }
      ranges.push({ start, end });
      start = end;
    }
  }
  return ranges;
}

export function matchRange(doc: TextSource, offset: number, size: number): ReferenceRange {
  const starts = doc.location?.starts;
  const lower = starts ? starts[unitAt(starts, offset)] : 0;
  const upper = starts ? starts[unitAt(starts, offset + size - 1) + 1] ?? doc.content.length : doc.content.length;
  return {
    start: safeBreak(doc.content, Math.max(lower, offset - 350)),
    end: safeBreak(doc.content, Math.min(upper, offset + size + 600)),
  };
}

export function matchesReference(doc: StoredReferenceDocument, revision?: string) {
  return revision ? doc.updatedAt === revision : doc.updatedAt === doc.createdAt;
}
