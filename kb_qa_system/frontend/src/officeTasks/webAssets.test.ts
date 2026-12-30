import { expect, it } from 'vitest';
import { generatedHtmlDocument } from './html';
import { newWebAsset, restoreWebAssets, webManifest, WEB_SPEC } from './webAssets';
import { createWebComponent, normalizeWebComponents } from '@/components/workbench/webDesignerSchema';
import { deliveryError } from './delivery';

const first = { name: 'same.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,AAAA', bytes: 3 };
const second = { ...first, dataUrl: 'data:image/png;base64,BBBB' };
const a = newWebAsset(first), b = newWebAsset(second);
const task = { sourceName: WEB_SPEC, sourceContent: JSON.stringify(webManifest([b, a])), referenceImages: [second, first] };

it('binds legacy indexes once and resolves per-task stable keys after reorder, replace and export', () => {
  const [bound] = normalizeWebComponents([{ ...createWebComponent('image', 0), imageIndex: 1 }], [a, b]);
  expect(bound.imageId).toBe(b.id);
  const url = 'asset://' + bound.imageId;
  const raw = '<html><body><img src="' + url + '"><style>div{background:url(' + url + ')}</style></body></html>';
  expect(generatedHtmlDocument(raw, task).split(second.dataUrl)).toHaveLength(3);
  expect(generatedHtmlDocument(raw, { ...task, referenceImages: [first, first] })).not.toContain(second.dataUrl);
  expect(generatedHtmlDocument(raw, task)).not.toContain(first.dataUrl);
  expect(generatedHtmlDocument('<html><img src="asset://image-2"></html>', [first, second])).toContain(second.dataUrl);
});

it('locates broken references before reporting readiness, without substituting a valid prefix', async () => {
  const broken = '<html>\n<img src="asset://' + a.id + '-typo"></html>';
  const message = await deliveryError({ ...task, title: '网页' }, { content: broken }, new AbortController().signal);
  expect(message).toContain('第 2 行');
  expect(message).toContain(a.id + '-typo');
  expect(() => generatedHtmlDocument('<html><img src="asset://image-1.png"></html>', [first])).toThrow('image-1.png');
  expect(() => restoreWebAssets(webManifest([a, a]), [first, first])).toThrow('不匹配');
  expect(() => restoreWebAssets(webManifest([a, b]), [first])).toThrow('数量');
});
