import type { EmbeddingProfile } from './core';
export type Request =
  | { id: number; type: 'init'; profile: EmbeddingProfile }
  | { id: number; type: 'plan'; text: string }
  | { id: number; type: 'embed'; passages: string[]; label: string; names: string[] }
  | { id: number; type: 'query'; text: string };
export type Reply = { id: number; type: 'progress'; message: string }
  | { id: number; type: 'result'; result: number[] | number[][] | null }
  | { id: number; type: 'error'; message: string };
