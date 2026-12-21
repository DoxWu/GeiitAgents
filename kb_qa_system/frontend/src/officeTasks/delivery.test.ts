import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { deliveryError } from './delivery';
import { markdownToDocx } from './docx';
import { buildDocumentMessages, documentModelScope } from './document';
import { generatedHtmlDocument } from './html';
import { exportMarkdownTableXlsx, parseFirstXlsxSheet } from './xlsx';
import { workImageFromBase64 } from '@/services/workbenchImages';

const signal = new AbortController().signal;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const image = workImageFromBase64(png, 'a.png');
const table = '| 名称 | 数量 |\n| --- | --- |\n| 甲 | 2 |';

it('rechecks actual workbooks and rejects prose, bad tables and unfinished generations', async () => {
  const task = { title: '进度', outputFormat: 'xlsx' as const };
  for (const content of ['纯文本', table + '\n| 乙 |']) expect(await deliveryError(task, { content }, signal)).toContain('尚未就绪');
  expect(await deliveryError(task, { content: table, finishReason: 'length' }, signal)).toContain('截断');
  expect(await deliveryError(task, { content: table, finishReason: 'stop' }, signal)).toBeUndefined();
  const data = await exportMarkdownTableXlsx(table + '\n\n' + table.replace('甲', '乙'), '进度');
  const result = await parseFirstXlsxSheet(data, { sheetName: '进度 2', range: 'A1:B2' });
  expect(result.csv).toBe('名称,数量\n乙,2');
});

it('requires a valid keyed PPT response and explains malformed output', async () => {
  const task = { sourceName: 'pptx-layout.json', title: '演示', instruction: '生成', sourceContent: JSON.stringify({ targets: [{ key: 'slide:one', page: '首页' }] }) };
  expect(buildDocumentMessages(task)[0].content).toContain('仅返回单个 JSON 对象');
  expect(await deliveryError(task, { content: '## 第一页' }, signal)).toContain('JSON');
  expect(await deliveryError(task, { content: '{}' }, signal)).toContain('首页');
  expect(await deliveryError(task, { content: '```json\n{"slide:one":"内容"}\n```' }, signal)).toBeUndefined();
});

it('embeds only local image bytes and refuses missing webpage assets', async () => {
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1, close() {} }));
  try {
    const result = await markdownToDocx('示例', '插图', 'standard', {}, [image]);
    const zip = await JSZip.loadAsync(result.bytes);
    const [media] = zip.file(/^word\/media\/.*png$/);
    expect(await media.async('base64')).toBe(png);
    const html = '<html><body><img src="asset://image-1"></body></html>';
    expect(generatedHtmlDocument(html, [image])).toContain(image.dataUrl);
    expect(() => generatedHtmlDocument(html)).toThrow('image-1');
  } finally { vi.unstubAllGlobals(); }
});

it('restores bound pictures, fills one page and renders every slide without touching existing copy', async () => {
  const { restoreDeck, splitDeck } = await import('./pptxSnapshot');
  const { newCompositionShape } = await import('./composition');
  const { applyPptxContent } = await import('./pptxContent');
  const { exportDesignedPptx } = await import('./pptxDesign');
  const deck = { title: '报告', theme: { primary:'#123456', secondary:'#abcdef', background:'#ffffff', surface:'#eeeeee', text:'#111111' }, slides: [
    { id:'a', layout:'custom' as const, title:'第一页', content:'', topic:'', image, extraImages:[{ ...image, name:'b.png' }], regions:[0, 1].map(index => ({ ...newCompositionShape(index), kind:'image' as const, imageIndex:index })) },
    { id:'b', layout:'bullets' as const, title:'第二页', content:'手写内容', topic:'有主题' },
    { id:'c', layout:'bullets' as const, title:'第三页', content:'', topic:'待补' },
  ] };
  const { slides, images } = splitDeck(deck);
  const snapshot = { ...deck, slides, targets:[{key:'slide:c',page:'第三页'}] };
  expect(() => restoreDeck(snapshot, [image])).toThrow('缺失');
  const content = JSON.stringify({ 'slide:c': '补齐内容' });
  const filled = applyPptxContent(restoreDeck(snapshot, images), content, snapshot.targets);
  expect(filled.slides[1].content).toBe('手写内容');
  expect(filled.slides[2].content).toBe('补齐内容');
  const zip = await JSZip.loadAsync(await exportDesignedPptx(filled));
  expect((await zip.file('ppt/slides/slide1.xml')!.async('text')).match(/<p:pic>/g)).toHaveLength(2);
  expect(await deliveryError({title:deck.title, outputFormat:'pptx', sourceName:'pptx-layout.json', sourceContent:JSON.stringify(snapshot), referenceImages: images}, {content}, signal)).toBeUndefined();
});

it('sends only selected page content and reindexes its original image without changing local export', () => {
  const input = { title:'deck', instruction:'write', sourceName:'pptx-layout.json', referenceImages:[image, {...image, name:'page2.png'}],
    sourceContent:JSON.stringify({ contextPageIds:['two'], slides:[{id:'one', content:'excluded text', imageIndex:0},{id:'two', content:'included text', imageIndex:1}] }) };
  const selected = documentModelScope(input);
  expect(selected.referenceImages?.map(i => i.name)).toEqual(['page2.png']);
  expect(JSON.parse(selected.sourceContent!).slides).toEqual([{id:'two', content:'included text', imageIndex:0}]);
  expect(JSON.stringify(buildDocumentMessages(selected))).not.toContain('excluded text');
  expect(input.referenceImages).toHaveLength(2);
  expect(input.sourceContent).toContain('excluded text');
});

it('combines long-task text and chart checkpoints in user order, reopens the project and writes an offline deck', async () => {
  const raster = await import('./chartImage');
  const render = vi.spyOn(raster, 'chartSvgToPng').mockResolvedValue(image);
  try {
    const { runPresentation } = await import('./runPresentation');
    const { restoreDeck, splitDeck } = await import('./pptxSnapshot');
    const { exportDesignedPptx } = await import('./pptxDesign');
    const checkpoint = { id:'first', taskId:'long', kind:'markdown' as const, version:1, mimeType:'text/markdown' as const,
      name:'review.md', content:'## 结论\n\n月度销量 25', sha256:'fixture', createdAt:new Date().toISOString() };
    const chart = { ...checkpoint, id:'second', name:'sales.svg', kind:'svg' as const, mimeType:'image/svg+xml' as const, content:'<svg />' };
    const deck = await runPresentation('long','月报',[chart,checkpoint], signal);
    const {slides, images} = splitDeck(deck);
    const restored = restoreDeck({ ...deck, slides }, images);
    const zip = await JSZip.loadAsync(await exportDesignedPptx(restored));
    expect(await zip.file('ppt/slides/slide1.xml')!.async('text')).toContain('<p:pic>');
    expect(await zip.file('ppt/slides/slide2.xml')!.async('text')).toContain('月度销量 25');
    await expect(runPresentation('other','混合任务',[checkpoint],signal)).rejects.toThrow('同一任务');
    await expect(runPresentation('long','截断',[{...checkpoint,finishReason:'length'}],signal)).rejects.toThrow('完整');
  } finally { render.mockRestore(); }
});
