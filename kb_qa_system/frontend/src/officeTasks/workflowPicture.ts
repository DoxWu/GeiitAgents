import type { WorkImage } from '@/types/workbench';
import { validateGeneratedWorkImage, workImageFromDataUrl } from '@/services/workbenchImages';

/** Keep the original in the run. Only make a PNG copy for WebP in PowerPoint
 * or for an explicitly requested PNG download. */
export async function workflowPicture(image: WorkImage, signal: AbortSignal, png = false) {
  signal.throwIfAborted();
  validateGeneratedWorkImage(image);
  const source = new Image(); source.src = image.dataUrl;
  try { await source.decode(); } catch { throw new Error(image.name + ' 无法解码，请检查图片。'); }
  signal.throwIfAborted();
  const width = source.naturalWidth, height = source.naturalHeight;
  if (!width || !height) throw new Error('图片尺寸无效。');
  const ratio = width / height / (16 / 9);
  const w = Math.max(3, Math.min(90, 79 * ratio)), h = Math.max(3, Math.min(79, 90 / ratio));
  const box = { x: (100 - w) / 2, y: 16 + (79 - h) / 2, w, h };
  if (image.mimeType === 'image/png' || !png && image.mimeType === 'image/jpeg') return { image, box };
  const canvas = document.createElement('canvas');
  try {
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('当前设备无法转换图片。');
    ctx.drawImage(source, 0, 0);
    const copy = workImageFromDataUrl(canvas.toDataURL('image/png'), image.name.replace(/\.[^.]+$/, '') + '.png');
    return { image: copy, box };
  } finally { canvas.width = canvas.height = 0; }
}
