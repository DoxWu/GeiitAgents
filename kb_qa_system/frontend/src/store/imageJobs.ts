import { otherResults } from '@/services/generatedImages';
import { create } from 'zustand';
import { ImageRecovery, recoverServerImage } from '@/api/serverImages';
import { subscribeAccountServer } from '@/services/accountServer';
import { useAuthStore } from './authStore';
import { useWorkbenchStore } from './workbenchStore';
import type { GeneratedWorkImage } from '@/types/workbench';
import type { ImageReceipt, ImageRequestInfo } from '@/officeTasks/composition';

interface ImageJob {
  controller?: AbortController;
  message?: string;
  recovery?: ImageRecovery;
  prompt: string;
  model: string;
  request?: ImageRequestInfo;
  saving?: boolean;
  unsaved?: { images: GeneratedWorkImage[]; createdAt: string };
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

export function discardStudioImages(id: string, index?: number) {
  const job = useImageJobs.getState()[id];
  if (job?.saving || !job?.unsaved) return;
  const images = job.unsaved.images.filter((_, i) => index !== undefined && i !== index);
  update(id, images.length ? { ...job, unsaved: { ...job.unsaved, images } }
    : { prompt: '', model: '', message: '已放弃未保存的图片。' });
}

/** Only commits bytes already received. No provider, retry ticket or new consent. */
export async function saveStudioImages(id: string) {
  const job = useImageJobs.getState()[id];
  if (!vault().unlocked || job?.saving || !job?.unsaved) return;
  const pending = { ...job, saving: true, message: '正在加密保存图片…' };
  const current = () => vault().unlocked && useImageJobs.getState()[id] === pending;
  update(id, pending);
  const { images, createdAt } = job.unsaved;
  const [image, ...extras] = images;
  const receipt: ImageReceipt = { prompt: job.prompt, model: job.model, createdAt, ...(job.request && { request: job.request }), ...(extras.length && { additionalImages: extras }) };
  try {
    await vault().flushImageTask();
    const task = vault().imageTasks.find(t => t.id === id);
    if (!current() || !task) return;
    const versions = [...(task.versions ?? [])];
    if (task.draft.result) versions.unshift({ ...(task.receipt ?? { model: '旧版记录', prompt: task.draft.finalPrompt ?? task.draft.prompt, createdAt: task.updatedAt }), image: task.draft.result });
    if (versions.length > 10) throw new Error('历史已满，请先下载并移除旧版。');
    await vault().saveImageTask({ ...task, pendingSince: undefined, updatedAt: new Date().toISOString(), receipt, versions, draft: { ...task.draft, result: image } }, false, true);
    if (current()) update(id, { model: job.model, prompt: job.prompt, message: job.model + ' · 已生成并加密保存' + (extras.length ? ' ' + images.length + ' 张图片' : '') + '。' });
  } catch (err) {
    if (current()) update(id, { ...job, message: '图片已生成但未保存。' + (err instanceof Error ? err.message : '请检查本机空间。') });
  }
}

export async function runStudioImage(id: string, prompt: string, model: string,
  generate?: (signal: AbortSignal, report: (model: string) => void) => Promise<GeneratedWorkImage>,
  details?: Promise<{ request: ImageRequestInfo; fallbackConnection?: string }>) {
  const previous = useImageJobs.getState()[id];
  if (!vault().unlocked || previous?.controller || previous?.unsaved || (!generate && !previous?.recovery)) return;
  const controller = new AbortController();
  const current = () => vault().unlocked && !controller.signal.aborted && useImageJobs.getState()[id]?.controller === controller;
  const job: ImageJob = generate ? { prompt, model, controller } : { ...previous, controller };
  update(id, job);
  let request: ImageRequestInfo | undefined;
  try {
    const info = details && await details;
    if (!current()) return;
    request = info?.request;
    await vault().flushImageTask();
    const task = vault().imageTasks.find(t => t.id === id);
    if (!current() || !task) return;
    // A lock, process exit or lost response must not make the previous image
    // appear to belong to this request. Never store provider links or tickets.
    if (generate && request) {
      await vault().saveImageTask({ ...task, pendingSince: new Date().toISOString() }, false, true);
      if (!current()) return;
    }
    const image = generate ? await generate(controller.signal, name => {
      if (info?.fallbackConnection && name !== job.model && request) request = { ...request, connection: info.fallbackConnection };
      model = name;
    }) : await recoverServerImage(job.recovery!.ticket, controller.signal);
    if (!current()) return;
    update(id, { prompt: job.prompt, model: generate ? model : job.model,
      request: generate ? request : job.request && { ...job.request, recovered: true },
      // Detach the first entry from the transport's WeakMap so discarding an
      // extra result also releases the only reference to its original bytes.
      unsaved: { images: [{ ...image }, ...otherResults(image)], createdAt: new Date().toISOString() } });
    await saveStudioImages(id);
  } catch (err) {
    if (!current()) return;
    const recovery = err instanceof ImageRecovery ? err : job.recovery;
    const message = err instanceof Error ? err.message : '请求未完成。';
    update(id, { model: recovery?.model ?? model, prompt: job.prompt, request: request ?? job.request, recovery, message });
  } finally {
    if (current()) update(id, { prompt, model, message: '任务已移除，未继续生成。' });
  }
}
