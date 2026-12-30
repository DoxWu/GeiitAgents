import { useLayoutEffect, useRef, useState } from 'react';
import { readWorkImages } from '@/services/workbenchImages';
import { useWorkbenchFence } from './useWorkbenchFence';
import type { WorkImage } from '@/types/workbench';

/** Files may finish reading after the user has opened another draft or page. */
export function useImageIntake(owner: string, accept: (images: WorkImage[]) => void, fail: (message: string) => void) {
  const [reading, setReading] = useState(false);
  const epoch = useRef(0), latest = useRef(accept), capture = useWorkbenchFence();
  useLayoutEffect(() => { latest.current = accept; });
  useLayoutEffect(() => {
    epoch.current++; setReading(false);
  }, [owner]);
  async function open(input: HTMLInputElement, remaining = 50) {
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (!files.length) return;
    if (files.length > remaining) { fail(remaining > 0 ? '本次最多还可添加 ' + remaining + ' 张图片。' : '图片数量已满，请先移除不需要的图片。'); return; }
    const version = ++epoch.current, active = capture();
    setReading(true);
    try {
      const images = await readWorkImages(files, true);
      if (active() && epoch.current === version) latest.current(images);
    } catch (error) {
      if (active() && epoch.current === version) fail(error instanceof Error ? error.message : '图片无法读取。');
    } finally { if (epoch.current === version) setReading(false); }
  }
  return { reading, open };
}
