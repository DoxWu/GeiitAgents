import { expect, it } from 'vitest';
import { defaultReading, readExcerpts, readingRequest } from './documentReading';
import type { DocumentChatUploadResponse } from '@/types/documentChat';

const file: DocumentChatUploadResponse = { file_name: 'manual.pdf', file_type: '.pdf', file_size: 4096, session_id: 'fixture',
  truncated: false, char_count: 135800, context_mode: 'excerpts', context_limit: 50000 };

it('uses no new request fields with an older API and respects a server-provided reading limit', () => {
  const choice = defaultReading(file);
  expect(choice).toEqual({ mode: 'auto', start: '1', end: '50000' });
  expect(readingRequest({ ...file, context_mode: undefined, truncated: true }, choice)).toEqual({});
  expect(readingRequest(file, choice)).toEqual({ reading_mode: 'auto' });
  expect(readingRequest(file, { ...choice, mode: 'overview' })).toEqual({ reading_mode: 'overview' });
  expect(readingRequest(file, { ...choice, mode: 'range' })).toEqual({ reading_mode: 'range', start_char: 1, end_char: 50000 });
  expect(defaultReading({ ...file, context_limit: 1000 }).end).toBe('1000');
});

it.each([['0', '1'], ['1', '50001'], ['x', '3'], ['1e3', '2000'], ['3', '2'], ['135800', '135801']])('invalidates %s–%s', (start, end) => {
  expect(readingRequest(file, { mode: 'range', start, end })).toBeNull();
});

it('matches Python code point positions and drops missing, unordered or inconsistent source data', () => {
  const part = { kind: 'document_excerpt', start: 300, end: 302, text: '甲😀乙' };
  expect(readExcerpts([part], file)).toEqual([part]);
  expect(readExcerpts([part, part], file)).toEqual([]);
  expect(readExcerpts([{ ...part, end: 303 }], file)).toEqual([]);
  expect(readExcerpts([{ ...part, kind: 'text' }], file)).toEqual([]);
  expect(readExcerpts([part], { ...file, context_limit: 2 })).toEqual([]);
});
