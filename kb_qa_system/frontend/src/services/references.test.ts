import { expect, it } from 'vitest';
import { freezeShards } from './vaultShards';
import { describeRange, freezeReference, matchRange, matchesReference, MAX_REFERENCES, readingRanges, referenceExcerpt,
  referenceSnapshot, safeBreak, validateReferenceDocuments } from './references';

const saved = { id: 'reference', name: 'handbook.pdf', content: 'first\n\nlast', createdAt: '2026-12-29T00:00:00Z', updatedAt: '2026-12-29T00:00:00Z' };

it('reuses unchanged reference shards while a changed document receives its own shard', () => {
  const doc = freezeReference({ ...saved, location: { kind: 'page', starts: [0, 7] }, original: btoa('fixture') });
  const data = { conversations: [], profiles: [], referenceDocuments: [doc] };
  const initial = freezeShards(data, new Map());
  expect(Object.isFrozen(doc.location!.starts)).toBe(true);
  expect(freezeShards(data, initial.parts).manifest).toEqual(initial.manifest);
  const mutable = { ...doc };
  const copy = { ...data, referenceDocuments: [mutable] };
  const before = freezeShards(copy, initial.parts);
  mutable.content = 'new text';
  expect(freezeShards(copy, before.parts).manifest).not.toEqual(initial.manifest);
});

it('bounds matches to parser-supplied pages and labels slides and ranges, even with false headings', () => {
  const first = '## 第 1 页\n\n## 第 2 页\n\n';
  const content = first + '## 第 2 页\n\n答复';
  const doc = { name: saved.name, content, location: { kind: 'page' as const, starts: [0, first.length] } };
  const range = matchRange(doc, content.indexOf('答复'), 2);
  expect(range).toEqual({ start: first.length, end: content.length });
  expect(referenceExcerpt(doc, range)).toMatch(/^【handbook\.pdf · 第 2 页 · 字符 \d+–\d+】\n## 第 2 页\n\n答复$/);
  expect(describeRange({ ...doc, location: { ...doc.location, kind: 'slide' } }, { start: 0, end: content.length })).toContain('幻灯片 1–2');
  expect(describeRange(doc, { start: 0, end: first.length })).toContain('第 1 页');
  expect(readingRanges(doc)).toEqual([{ start: 0, end: first.length }, range]);
});

it('does not split UTF-16 pairs, drop text at separators or lose a hit near the end of a long source', () => {
  const content = 'x'.repeat(39999) + '😀' + 'x'.repeat(31000) + '\n\n' + 'y'.repeat(70000) + '\r\n \r\n末尾答案';
  const doc = { content, name: '长文.docx' };
  const parts = readingRanges(doc);
  expect(parts[0].end).toBe(39999);
  expect(parts.map(r => content.slice(r.start, r.end)).join('')).toBe(content);
  expect(parts.every(r => r.end - r.start <= 40000 && r.start === safeBreak(content, r.start))).toBe(true);
  const excerpt = referenceExcerpt(doc, matchRange(doc, content.length - 4, 4));
  expect(excerpt).toContain('第 2–3 段');
  expect(excerpt).toMatch(/末尾答案$/);
  expect(excerpt.length).toBeLessThan(500);
});

it('accepts legacy snapshots but never attaches an optional original to reader data', () => {
  const original = btoa('source');
  expect(() => validateReferenceDocuments([saved])).not.toThrow();
  expect(() => validateReferenceDocuments([{ ...saved, original }])).not.toThrow();
  expect(referenceSnapshot({ ...saved, original })).not.toHaveProperty('original');
  expect(matchesReference(saved)).toBe(true);
  const changed = { ...saved, updatedAt: '2026-12-30T00:00:00Z' };
  expect(matchesReference(changed)).toBe(false);
  expect(matchesReference(changed, saved.updatedAt)).toBe(false);
  expect(matchesReference(changed, changed.updatedAt)).toBe(true);
});

it.each([[], [1], [0, -1], [0, 0], [0, 2, 1], [0, 1.5], [0, saved.content.length], [0, 99]])('rejects malformed ranges %#', (...starts) => {
  expect(() => validateReferenceDocuments([{ ...saved, location: { kind: 'page', starts } }])).toThrow();
});

it('validates locations, originals, identifiers and capacity in a backup before restoration', () => {
  for (const change of [
    { original: 'bad!/===' }, { original: 'AA==', name: '../unsafe.pdf' }, { original: 'AA==', name: 'not-an-original.csv' },
    { content: 'a😀b', location: { kind: 'page', starts: [0, 2] } }, { location: { kind: 'wrong', starts: [0] } },
    { content: 'x'.repeat(2097153) }, { content: 'x\0y' }, { updatedAt: 'not-a-date' }, { extra: true },
  ]) expect(() => validateReferenceDocuments([{ ...saved, ...change }])).toThrow();
  expect(() => validateReferenceDocuments([saved, saved])).toThrow();
  const items = Array.from({ length: MAX_REFERENCES }, (_, i) => ({ ...saved, id: String(i) }));
  expect(() => validateReferenceDocuments(items)).not.toThrow();
  expect(() => validateReferenceDocuments([...items, saved])).toThrow();
});
