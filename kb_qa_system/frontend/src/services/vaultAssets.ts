import type { VaultData, GeneratedWorkImage } from '@/types/workbench';

type WithImages = Pick<VaultData, 'conversations' | 'imageDraft' | 'imageTasks' | 'pptxDraft' | 'taskRuns' | 'workflowSchedules' | 'editorProjects'>;
/** Count original bytes once across the editor, task snapshots and generated versions. */
export function vaultImageBytes(data: WithImages, extra: GeneratedWorkImage[] = []): number {
  const seen = new Set<string>();
  let sum = 0;
  const add = (image?: GeneratedWorkImage) => {
    if (!image || seen.has(image.dataUrl)) return;
    seen.add(image.dataUrl); sum += image.bytes;
  };
  for (const project of data.editorProjects ?? []) {
    project.images.forEach(add);
    // Count copies separately: portable backups serialize one original per project.
    if (project.template) sum += project.template.bytes;
  }
  for (const conversation of data.conversations) for (const msg of conversation.messages) msg.images?.forEach(add);
  const inputs = (input?: import('@/workflows/definition').WorkflowInput) => {
    for (const file of input?.files ?? []) if (file.kind === 'input_image') add(file.image);
  };
  for (const task of data.taskRuns ?? []) { task.referenceImages?.forEach(add); inputs(task.workflow?.input); }
  for (const schedule of data.workflowSchedules ?? []) inputs(schedule.input);
  for (const slide of data.pptxDraft?.slides ?? []) { add(slide.image); slide.extraImages?.forEach(add); }
  for (const task of data.imageTasks ?? []) {
    task.receipt?.additionalImages?.forEach(add);
    task.versions?.forEach(v => { add(v.image); v.additionalImages?.forEach(add); });
    task.draft.references.forEach(add); add(task.draft.result);
  }
  data.imageDraft?.references.forEach(add); add(data.imageDraft?.result); extra.forEach(add);
  return sum;
}

// References are backward-only within one authenticated snapshot, never files or network URLs.
export function serializeSnapshot(data: unknown) {
  const seen = new Map<string, number>();
  return JSON.stringify(data, function (key, value) {
    if (key !== 'dataUrl' || typeof value !== 'string' || !value.startsWith('data:image/') || !this.mimeType) return value;
    const index = seen.get(value);
    if (index !== undefined) return { vaultImageRef: index };
    seen.set(value, seen.size);
    return value;
  });
}
export function readSnapshot(text: string) {
  const seen: string[] = [];
  return JSON.parse(text, function (key, value) {
    if (key === 'dataUrl' && this.mimeType) {
      if (typeof value === 'string' && value.startsWith('data:image/')) seen.push(value);
      else if (value && Number.isSafeInteger(value.vaultImageRef) && Object.keys(value).length === 1) {
        const resolved = seen[value.vaultImageRef];
        if (!resolved) throw new Error('加密库中的图片引用已失效。');
        return resolved;
      }
    }
    return value;
  });
}
