import type { GeneratedWorkImage, WorkImage } from '@/types/workbench';
import { validateGeneratedImageAsset } from './generatedImages';
import { base64ByteLength, decodeBase64, encodeBase64 } from './binaryBase64';
import { GENERATED_IMAGE_TOO_LARGE, MAX_GENERATED_IMAGE_BYTES, MAX_VAULT_IMAGE_BYTES } from './workbenchCapacity';
export { MAX_GENERATED_IMAGE_BYTES, MAX_VAULT_IMAGE_BYTES } from './workbenchCapacity';

export const MAX_WORK_IMAGE_BYTES = 1_500_000;
export const MAX_CONVERSATION_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_GENERATED_IMAGE_DATA_URL_LENGTH = Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4 + 32;
export const MAX_IMAGES_PER_MESSAGE = 3;
export const MAX_IMAGES_PER_TASK = 50;

export async function readWorkImages(files: FileList | File[], originals = false): Promise<WorkImage[]> {
  if (originals && files.length > MAX_IMAGES_PER_TASK) throw new Error('一次最多添加 50 张素材。');
  if (!originals && files.length > MAX_IMAGES_PER_MESSAGE) throw new Error('每条消息最多附加 3 张图片。');
  const images: WorkImage[] = [];
  let total = 0;
  for (const file of Array.from(files)) {
    if (file.size < 1 || file.size > (originals ? MAX_GENERATED_IMAGE_BYTES : MAX_WORK_IMAGE_BYTES)) throw new Error(originals ? '每张原图不能超过 64 MiB。' : '每张输入图片不能超过 1.5 MiB。');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const mimeType = imageType(bytes);
    if (!mimeType || file.type && file.type !== mimeType) throw new Error('仅支持内容有效且类型一致的 PNG、JPEG 或 WebP 图片。');
    total += bytes.byteLength;
    if (originals && total > MAX_VAULT_IMAGE_BYTES) throw new Error('原图总量超过 128 MiB。');
    if (!originals && total > MAX_CONVERSATION_IMAGE_BYTES) throw new Error('本次选择的图片总量超过 4 MiB。');
    images.push({ name: file.name.slice(0, 240) || 'image', mimeType, dataUrl: `data:${mimeType};base64,${encodeBase64(bytes)}`, bytes: bytes.byteLength });
  }
  return images;
}

export function imageType(bytes: Uint8Array): WorkImage['mimeType'] | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && String.fromCharCode(...bytes.subarray(1, 4)) === 'PNG' && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') return 'image/webp';
}

function validateImage(image: WorkImage, maxBytes: number): void {
  if (!image || !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)
      || typeof image.name !== 'string' || image.name.length > 240 || !Number.isSafeInteger(image.bytes)
      || image.bytes < 1 || image.bytes > maxBytes) throw new Error('图片附件无效或超限。');
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(image.dataUrl);
  if (!match || match[1] !== image.mimeType || match[2].length % 4 !== 0 || Math.floor(match[2].length * 3 / 4) - (match[2].endsWith('==') ? 2 : match[2].endsWith('=') ? 1 : 0) !== image.bytes) throw new Error('图片数据无效。');
  // The full base64 alphabet and byte count were checked above. Only decode
  // the signature for validation; saving/reloading must not copy every pixel.
  const decoded = decodeBase64(match[2].slice(0, 16));
  if (imageType(decoded) !== image.mimeType) throw new Error('图片内容与类型不匹配。');
}

export function validateWorkImage(image: WorkImage): void {
  validateImage(image, MAX_WORK_IMAGE_BYTES);
}

export function validateGeneratedWorkImage(image: WorkImage): void {
  validateImage(image, MAX_GENERATED_IMAGE_BYTES);
}

export function imageByteLabel(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + ' KiB' : (bytes / 1024 ** 2).toFixed(2) + ' MiB';
}
function downloadData(image: GeneratedWorkImage, index?: number) {
  validateGeneratedImageAsset(image);
  const encoded = image.dataUrl.slice(image.dataUrl.indexOf(',') + 1);
  const bytes = decodeBase64(encoded);
  const extension = image.mimeType === 'image/svg+xml' ? 'svg' : image.mimeType === 'image/jpeg' ? 'jpg' : image.mimeType.slice('image/'.length);
  const baseName = Array.from(image.name, character => character.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(character) ? '_' : character).join('')
    .replace(/\.(?:png|jpe?g|webp|svg|gif)$/i, '')
    .replace(/[. ]+$/g, '')
    .slice(0, 200) || 'generated-image';
  return { bytes, fileName: (index === undefined ? '' : String(index + 1).padStart(2, '0') + '-') + baseName + '.' + extension };
}
function saveBlob(blob: Blob, name: string) {
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = name;
  link.hidden = true;
  try {
    document.body.append(link);
    link.click();
  } finally {
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  }
}

export function downloadGeneratedWorkImage(image: GeneratedWorkImage, index?: number): void {
  const { bytes, fileName } = downloadData(image, index);
  saveBlob(new Blob([bytes], { type: image.mimeType }), fileName);
}

export async function downloadImageBatch(images: GeneratedWorkImage[], current: () => boolean) {
  const { default: Zip } = await import('jszip');
  if (!current()) return;
  const zip = new Zip();
  for (const [i, image] of images.entries()) {
    const { bytes, fileName } = downloadData(image, i);
    zip.file(fileName, bytes);
  }
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  if (current()) saveBlob(blob, 'generated-images.zip');
}

export function workImageFromDataUrl(dataUrl: string, name: string): WorkImage {
  if (typeof dataUrl !== 'string' || dataUrl.length > MAX_GENERATED_IMAGE_DATA_URL_LENGTH) throw new Error(GENERATED_IMAGE_TOO_LARGE);
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length % 4 !== 0) throw new Error('生图模型返回的数据格式无效。');
  const bytes = base64ByteLength(match[2]);
  if (bytes > MAX_GENERATED_IMAGE_BYTES) throw new Error(GENERATED_IMAGE_TOO_LARGE);
  const mimeType = imageType(decodeBase64(match[2].slice(0, 16)));
  if (!mimeType || mimeType !== match[1]) throw new Error('生图模型返回的数据格式无效。');
  const image = { name: name.slice(0, 240) || 'generated-image.png', mimeType, dataUrl, bytes };
  return image;
}

export function workImageFromBase64(encoded: string, name: string): WorkImage {
  if (encoded.length > Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4) throw new Error(GENERATED_IMAGE_TOO_LARGE);
  const mime = imageType(decodeBase64(encoded.slice(0, 16)));
  if (!mime) throw new Error('生图模型返回的数据格式无效。');
  return workImageFromDataUrl(`data:${mime};base64,${encoded}`, name);
}


/** Cache only against live originals, never persist a reduced copy in the library. */
const previews = new WeakMap<WorkImage, Map<string, Promise<WorkImage>>>();
export function inputBudget(count: number) {
  return Math.min(MAX_WORK_IMAGE_BYTES, Math.floor(MAX_CONVERSATION_IMAGE_BYTES / Math.max(1, count)));
}

async function fitImage(image: WorkImage, budget: number, editing: boolean) {
  const source = new Image();
  source.src = image.dataUrl;
  try { await source.decode(); } catch { throw new Error(image.name + ' 无法在本机读取，请换图或移除该图片。'); }
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建图片副本，请移除或替换此图。');
  try {
    let previous = 0;
    const edges = editing ? [4096, 3072, 2400, 1920, 1600, 1280, 960, 640, 384] : [1600, 1280, 960, 640, 384];
    const preserveAlpha = editing && image.mimeType !== 'image/jpeg';
    for (const edge of edges) {
      const longest = Math.max(source.naturalWidth, source.naturalHeight);
      const size = Math.min(edge, longest);
      if (size === previous) continue;
      previous = size;
      canvas.width = Math.max(1, Math.round(source.naturalWidth * size / longest));
      canvas.height = Math.max(1, Math.round(source.naturalHeight * size / longest));
      if (!preserveAlpha) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, preserveAlpha ? 'image/webp' : 'image/jpeg', .86));
      if (!blob || blob.size > budget) continue;
      const suffix = blob.type === 'image/jpeg' ? 'jpg' : blob.type.slice(6);
      const name = image.name.slice(0, 210) + '-' + canvas.width + 'x' + canvas.height + '.' + suffix;
      return workImageFromBase64(encodeBase64(new Uint8Array(await blob.arrayBuffer())), name);
    }
    throw new Error(image.name + ' 的副本仍过大，请换图或移除该图片。');
  } finally {
    canvas.width = canvas.height = 0;
  }
}

/** Editing transmits all selected references; only vision requests may select a subset. */
export async function visionCopies(images: WorkImage[], editing = false) {
  if (editing && images.length > 2) throw new Error('生图最多可发送2张参考图片。');
  const selected = images.slice(0, MAX_IMAGES_PER_MESSAGE);
  const budget = inputBudget(selected.length);
  const copies: WorkImage[] = [];
  for (const image of selected) {
    validateGeneratedWorkImage(image);
    if (image.bytes <= budget) { copies.push(image); continue; }
    const cache = previews.get(image) ?? new Map<string, Promise<WorkImage>>();
    const key = (editing ? 'edit:' : 'vision:') + budget;
    if (!cache.has(key)) {
      previews.set(image, cache);
      cache.set(key, fitImage(image, budget, editing).catch(e => { cache.delete(key); throw e; }));
    }
    copies.push(await cache.get(key)!);
  }
  return copies;
}
