import { validateTemplate } from '@/officeTasks/templateFields';
import { validateGeneratedWorkImage } from './workbenchImages';
import type { EditorProject } from '@/types/workbench';

export function validateEditorProjects(raw: unknown): asserts raw is EditorProject[] {
  const invalid = () => { throw new Error('草稿无效或已满。请清理旧草稿，最多可保存 100 份。'); };
  if (!Array.isArray(raw) || raw.length > 100) return invalid();
  const ids = new Set<string>();
  for (const item of raw) {
    if (!item || Object.keys(item).some(key => !['id','kind','title','content','images','updatedAt','template'].includes(key))
      || typeof item.id !== 'string' || !item.id || item.id.length > 180 || ids.has(item.id)
      || !['document','web','chart','slides','chat','template'].includes(item.kind) || typeof item.title !== 'string' || item.title.length > 120
      || typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))
      || !Array.isArray(item.images) || item.images.length > 50 || typeof item.content !== 'string' || item.content.length > 1_000_000) invalid();
    ids.add(item.id);
    for (const image of item.images) {
      if (Object.keys(image).some(key => !['name','mimeType','bytes','dataUrl'].includes(key))) invalid();
      validateGeneratedWorkImage(image);
    }
    const fields = JSON.parse(item.content);
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) invalid();
    if (item.kind === 'template') validateTemplate(item.template, fields, item.images.length);
    else if ('template' in item) invalid();
  }
}
