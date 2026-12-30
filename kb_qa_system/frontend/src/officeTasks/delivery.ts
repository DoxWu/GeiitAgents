import type { TaskRun, WorkArtifact } from '@/types/workbench';
import { WEB_SPEC } from './webAssets';

/** Exercise the same offline renderer used by the download button, before reporting success. */
export async function deliveryError(task: Pick<TaskRun, 'title' | 'outputFormat' | 'sourceName' | 'sourceContent' | 'referenceImages'>,
  artifact: Pick<WorkArtifact, 'content' | 'finishReason'>, signal: AbortSignal): Promise<string | undefined> {
  const { content, finishReason } = artifact;
  const format = task.sourceName === WEB_SPEC ? 'html' : task.outputFormat;
  if (!format && task.sourceName !== 'pptx-layout.json') return;
  try {
    if (finishReason && finishReason !== 'stop') throw new Error('模型没有完整输出，请检查截断内容。');
    if (task.sourceName === 'pptx-layout.json') {
      const { parsePptxContent, applyPptxContent } = await import('./pptxContent');
      const snapshot = JSON.parse(task.sourceContent ?? '{}');
      parsePptxContent(snapshot.targets, content);
      if (format === 'pptx') {
        const { restoreDeck } = await import('./pptxSnapshot');
        const deck = applyPptxContent(restoreDeck(snapshot, task.referenceImages), content, snapshot.targets);
        const bytes = await (await import('./pptxDesign')).exportDesignedPptx(deck);
        const zip = await (await import('jszip')).default.loadAsync(bytes);
        if (!zip.file('ppt/presentation.xml') || deck.slides.some((_, i) => !zip.file('ppt/slides/slide' + (i + 1) + '.xml'))) throw new Error('生成的演示文稿缺页。');
      }
      return;
    }
    if (format === 'html') {
      (await import('./html')).generatedHtmlDocument(content, task);
      return;
    }
    if (!format || format === 'markdown') return;
    if (format === 'xls') {
      const bytes = await (await import('./xls')).exportMarkdownTableXls(content, task.title);
      if (bytes[0] !== 0xd0 || bytes[1] !== 0xcf) throw new Error('工作簿结构无效。');
      return;
    }
    const bytes = format === 'xlsx' ? await (await import('./xlsx')).exportMarkdownTableXlsx(content, task.title)
      : format === 'pptx' ? (await (await import('./pptx')).exportMarkdownPptx(content, task.title)).bytes
      : (await (await import('./docxClient')).exportDocx(content, task.title, signal, 'standard', {}, task.referenceImages)).bytes;
    const zip = await (await import('jszip')).default.loadAsync(bytes);
    const part = format === 'xlsx' ? 'xl/worksheets/sheet1.xml' : format === 'pptx' ? 'ppt/slides/slide1.xml' : 'word/document.xml';
    if (!zip.file('[Content_Types].xml') || !zip.file(part)) throw new Error('文件结构不完整。');
  } catch (error) {
    return '草稿已保留，' + (format?.toUpperCase() ?? '内容') + ' 尚未就绪：' + (error instanceof Error ? error.message : '请检查输出格式。');
  }
}
