import type { TaskRun, WorkImage } from '@/types/workbench';

export const WEB_SPEC = 'web-design-spec.json';
export const WEB_ASSET_VERSION = 2;
export type WebAsset = { id: string; image: WorkImage };
export type WebSource = Pick<TaskRun, 'sourceName' | 'sourceContent' | 'referenceImages'>;
const idPattern = /^pic-[a-f0-9]{16}$/;

export function newWebAsset(image: WorkImage): WebAsset {
  return { id: 'pic-' + crypto.randomUUID().replace(/-/g, '').slice(0, 16), image };
}

export function webManifest(assets: WebAsset[]) {
  return {
    assetVersion: WEB_ASSET_VERSION,
    images: assets.map(({ id, image }) => ({
      id, src: 'asset://' + id, name: image.name, mimeType: image.mimeType, bytes: image.bytes,
    })),
  };
}

// WorkImage remains the shared on-disk format. Keep the slot keys in the
// project/task snapshot so archived HTML always resolves against its own inputs.
export function restoreWebAssets(snapshot: { assetVersion?: unknown; images?: unknown }, originals: WorkImage[]): WebAsset[] {
  if (snapshot.assetVersion === undefined) return originals.map(newWebAsset);
  if (snapshot.assetVersion !== WEB_ASSET_VERSION) throw new Error('此网页的素材版本不受支持，请更新应用后再打开。');
  const manifest = snapshot.images;
  if (!Array.isArray(manifest) || manifest.length !== originals.length) throw new Error('网页的素材清单与原图数量不一致，请检查原始工程。');
  const seen = new Set<string>();
  return originals.map((image, i) => {
    const row = manifest[i];
    if (typeof row?.id !== 'string' || !idPattern.test(row.id) || seen.has(row.id) || row.src !== 'asset://' + row.id
      || row.name !== image.name || row.mimeType !== image.mimeType || row.bytes !== image.bytes) {
      throw new Error('网页第 ' + (i + 1) + ' 张原图与素材清单不匹配，请核对源文件。');
    }
    seen.add(row.id);
    return { id: row.id, image };
  });
}

export function webTaskAssets(task: WebSource): WebAsset[] {
  const originals = task.referenceImages ?? [];
  if (task.sourceName === WEB_SPEC && task.sourceContent) {
    let source;
    try { source = JSON.parse(task.sourceContent); } catch { throw new Error('网页设计设置无法读取，请检查源文件。'); }
    if (source?.assetVersion !== undefined) return restoreWebAssets(source, originals);
  }
  return originals.map((image, i) => ({ id: 'image-' + (i + 1), image }));
}

/** Bind only complete placeholders; a missing or mistyped key must never
 * silently fall back to another image or an empty src. */
export function embedWebAssets(raw: string, assets: WebAsset[]): string {
  const lookup = new Map<string, WorkImage>();
  assets.forEach(({ id, image }, i) => {
    lookup.set(id, image);
    // Old HTML and manually edited drafts use one-based snapshot positions.
    lookup.set('image-' + (i + 1), image);
  });
  const originalSize = assets.reduce((n, { image }) => n + image.dataUrl.length, 0);
  // Allow common hero + thumbnail reuse without unbounded string expansion.
  let remaining = Math.min(180 * 1024 * 1024, Math.max(7_990_000, 2 * originalSize + 1_000_000)) - raw.length;
  return raw.replace(/asset:\/\/([^\s"'<>(),;`\]}]*)/gi, (token, key: string, offset: number) => {
    const image = lookup.get(key);
    if (!image) {
      const line = raw.slice(0, offset).split('\n').length;
      throw new Error('网页第 ' + line + ' 行缺少素材 ' + token.slice(0, 100) + '，请核对素材地址并保存新版本。');
    }
    remaining -= image.dataUrl.length - token.length;
    if (remaining < 0) throw new Error('网页内嵌原图后过大，请减少重复引用或使用更小的图片。');
    return image.dataUrl;
  });
}
