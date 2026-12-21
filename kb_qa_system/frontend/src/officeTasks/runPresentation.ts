import type { WorkArtifact } from '@/types/workbench';
import { chartSvgToPng } from './chartImage';
import { markdownSlides } from './pptx';
import { validatePptxDesign, type PptxDesignSlide } from './pptxDesign';
import { newCompositionShape } from './composition';

/** Convert checked, ordered checkpoints. No model or tool is invoked again. */
export async function runPresentation(taskId: string, title: string, sources: WorkArtifact[], signal: AbortSignal) {
  if (!sources.length || sources.some(a => a.taskId !== taskId || a.finishReason && a.finishReason !== 'stop')) {
    throw new Error('请选择同一任务中已完整生成的文稿或图表。');
  }
  const slides: PptxDesignSlide[] = [];
  function append(slide: PptxDesignSlide) {
    if (slides.length >= 50) throw new Error('内容超过 50 页，请减少勾选的成果，分批导出。');
    slides.push(slide);
  }
  for (const artifact of sources) {
    signal.throwIfAborted();
    const name = artifact.name.replace(/\.(svg|md)$/i, '').slice(0, 120) || '成果';
    if (artifact.kind === 'svg') {
      const image = await chartSvgToPng(artifact.content, artifact.name, signal);
      append({ id: crypto.randomUUID(), layout:'custom', title:name, topic:'', content:'', image, regions:[
        { ...newCompositionShape(0), kind:'text', text:name, color:'#1B4A45', x:5, y:3, w:90, h:11 },
        { ...newCompositionShape(1), kind:'image', imageIndex:0, x:8, y:16, w:84, h:79 },
      ] });
      continue;
    }
    for (const section of markdownSlides(artifact.content, name)) {
      const lines = section.body.flatMap(block => block.kind === 'table' ? block.rows.map(row => row.join(' | ')) : [block.text]);
      if (!lines.length) continue;
      let text = '', page = 0;
      function flush() {
        if (text.trim()) append({ id:crypto.randomUUID(), title: page++ ? section.title.slice(0, 117) + '（续）' : section.title,
          content:text, topic:'', layout:'bullets' });
        text = '';
      }
      for (const line of lines) {
        for (const chunk of line.match(/[\s\S]{1,380}/gu) ?? []) {
          if (text && (text.length + chunk.length > 430 || text.split('\n').length >= 6)) flush();
          text += (text ? '\n' : '') + chunk;
        }
      }
      flush();
    }
  }
  return validatePptxDesign({ title: title.slice(0, 100), slides, theme: {
    primary:'#187A72', secondary:'#C8903A', background:'#F4F6F3', surface:'#FFFFFF', text:'#202B29',
  } });
}
