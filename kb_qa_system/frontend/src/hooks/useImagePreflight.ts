import { useEffect, useMemo, useState } from 'react';
import { inputBudget, visionCopies } from '@/services/workbenchImages';
import type { WorkImage } from '@/types/workbench';

interface Prepared {
  sources: WorkImage[];
  editing: boolean;
  copies?: WorkImage[];
  error?: string;
}

export function useImagePreflight(images: WorkImage[], mode: 'vision' | 'edit' | 'text' = 'vision') {
  const editing = mode === 'edit';
  const [a, b, c] = mode === 'text' ? [] : images;
  const sources = useMemo(() => [a, b, c].filter(Boolean), [a, b, c]);
  const [prepared, setPrepared] = useState<Prepared>();
  const overflow = editing && images.length > 2;
  const resize = sources.some(image => image.bytes > inputBudget(sources.length));
  useEffect(() => {
    setPrepared(undefined);
    if (overflow || !resize) return;
    let active = true;
    void visionCopies(sources, editing).then(copies => {
      if (active) setPrepared({ sources, editing, copies });
    }).catch(e => {
      if (active) setPrepared({ sources, editing, error: e instanceof Error ? e.message : '图片副本准备失败，请换图。' });
    });
    return () => { active = false; };
  }, [sources, editing, overflow, resize]);
  // An old conversion must never authorize the next selection, even during the render before effects run.
  const current = prepared?.sources === sources && prepared.editing === editing ? prepared : undefined;
  const copies = overflow ? undefined : resize ? current?.copies : sources;
  const error = overflow ? '生图最多可发送2张参考图片。' : current?.error;
  return { sources, copies, error, editing, omitted: images.length - sources.length };
}
