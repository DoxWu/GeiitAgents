import { otherResults } from '@/services/generatedImages';
import { create } from 'zustand';
import { ImageRecovery, recoverServerImage } from '@/api/serverImages';
import { subscribeAccountServer } from '@/services/accountServer';
import { useAuthStore } from './authStore';
import { useWorkbenchStore } from './workbenchStore';
import type { GeneratedWorkImage } from '@/types/workbench';

interface ImageJob {
  controller?: AbortController;
  message?: string;
  recovery?: ImageRecovery;
  prompt: string;
  model: string;
  extras?: GeneratedWorkImage[];
  unsaved?: GeneratedWorkImage;
}
export const useImageJobs = create<Record<string, ImageJob>>(() => ({}));
const vault = useWorkbenchStore.getState;
const update = (id: string, job: ImageJob) => useImageJobs.setState({ [id]: job });
function clearJobs() {
  for (const job of Object.values(useImageJobs.getState())) job.controller?.abort();
  useImageJobs.setState({}, true);
}
subscribeAccountServer(clearJobs);
useAuthStore.subscribe((s, old) => {
  if (s.user?.id !== old.user?.id || s.isAuthenticated !== old.isAuthenticated) clearJobs();
});
useWorkbenchStore.subscribe((s, old) => {
  if (!s.unlocked) { if (old.unlocked) clearJobs(); return; }
  if (s.imageTasks === old.imageTasks) return;
  for (const task of old.imageTasks) if (!s.imageTasks.some(t => t.id === task.id)) {
    const next = { ...useImageJobs.getState() };
    next[task.id]?.controller?.abort(); delete next[task.id]; useImageJobs.setState(next, true);
  }
});

export function cancelStudioImage(id: string) {
  const job = useImageJobs.getState()[id];
  if (!job?.controller) return;
  job.controller.abort();
  update(id, { ...job, controller: undefined, message: '已停止等待。供应商可能已受理，请先核对记录。' });
}

export async function runStudioImage(id: string, prompt: string, model: string,
  generate?: (signal: AbortSignal, report: (model: string) => void) => Promise<GeneratedWorkImage>) {
  const previous = useImageJobs.getState()[id];
  if (!vault().unlocked || previous?.controller || (!generate && !previous?.recovery)) return;
  const controller = new AbortController();
  const current = () => vault().unlocked && !controller.signal.aborted && useImageJobs.getState()[id]?.controller === controller;
  const job: ImageJob = generate ? { prompt, model, controller } : { ...previous, controller };
  update(id, job);
  let image: GeneratedWorkImage | undefined;
  try {
    await vault().flushImageTask();
    if (!current() || !vault().imageTasks.some(t => t.id === id)) return;
    image = generate ? await generate(controller.signal, name => { model = name; }) : await recoverServerImage(job.recovery!.ticket, controller.signal);
    if (!current()) return;
    await vault().flushImageTask();
    const task = vault().imageTasks.find(t => t.id === id);
    if (!current() || !task) return;
    const receipt = { prompt: job.prompt, model: generate ? model : job.model, createdAt: new Date().toISOString() };
    const versions = [...(task.versions ?? [])];
    const extras = otherResults(image);
    if (task.draft.result) versions.unshift({ ...(task.receipt ?? { model: '旧版记录', prompt: task.draft.finalPrompt ?? task.draft.prompt, createdAt: task.updatedAt }), image: task.draft.result });
    if (versions.length > 10) throw new Error('历史已满，请先下载并移除旧版。');
    await vault().saveImageTask({ ...task, updatedAt: receipt.createdAt, receipt, versions, draft: { ...task.draft, result: image } }, false, true);
    if (current()) update(id, { ...receipt, extras, message: receipt.model + ' · 已生成并加密保存。' });
  } catch (err) {
    if (!current()) return;
    const recovery = err instanceof ImageRecovery ? err : !image ? job.recovery : undefined;
    const message = (image ? '图片已生成但未保存，请先另存。' : '') + (err instanceof Error ? err.message : '请求未完成。');
    update(id, { model: recovery?.model ?? model, prompt: job.prompt, recovery, message, unsaved: image, extras: image ? otherResults(image) : undefined });
  } finally {
    if (current()) update(id, { prompt, model, message: '任务已移除，未继续生成。' });
  }
}
