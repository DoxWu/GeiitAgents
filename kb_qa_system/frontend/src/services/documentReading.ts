import type { DocumentChatUploadResponse, DocumentExcerpt, ReadingChoice } from '@/types/documentChat';

export function defaultReading(file: DocumentChatUploadResponse): ReadingChoice {
  return { mode: 'auto', start: '1', end: String(Math.min(file.char_count, file.context_limit ?? 50000)) };
}

export function readingRequest(file: DocumentChatUploadResponse | null, choice: ReadingChoice) {
  // Older APIs expose only 'truncated'. Never offer a range into unavailable text.
  if (!file?.context_mode || !file.context_limit) return {};
  if (choice.mode !== 'range') return { reading_mode: choice.mode };
  const start = Number(choice.start), end = Number(choice.end);
  if (!/^\d+$/.test(choice.start) || !/^\d+$/.test(choice.end) ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 1 || end < start || end > file.char_count || end - start + 1 > file.context_limit) return null;
  return { reading_mode: choice.mode, start_char: start, end_char: end };
}

export function readExcerpts(raw: unknown[], file: DocumentChatUploadResponse): DocumentExcerpt[] {
  if (!file.context_limit || !Array.isArray(raw)) return [];
  let previous = 0, remaining = file.context_limit;
  const items: DocumentExcerpt[] = [];
  for (const entry of raw) {
    const item = entry as Partial<DocumentExcerpt> | null;
    if (!item || item.kind !== 'document_excerpt' || typeof item.text !== 'string' || !item.start || !item.end ||
      !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) || item.start <= previous ||
      item.end > file.char_count || item.end < item.start || item.end - item.start + 1 > remaining ||
      item.text.length > 2 * remaining || Array.from(item.text).length !== item.end - item.start + 1) return [];
    previous = item.end;
    remaining -= item.end - item.start + 1;
    items.push({ kind: item.kind, text: item.text, start: item.start, end: item.end });
  }
  return items;
}
