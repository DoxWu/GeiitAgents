import { connectionMode } from './useVisionChoice';
import { ImagePreflight } from './ImagePreflight';
import { ImageEvidence } from './ImageEvidence';
import { sha256Text } from '@/officeTasks/document';
import { getAccountServer } from '@/services/accountServer';
import { useImagePreflight } from '@/hooks/useImagePreflight';
import { ModelProgress } from './ModelProgress';
import { scheduleModel } from '@/services/modelQueue';
import { useEffect, useRef, useState } from 'react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { GeneratedWorkImage, WorkImage } from '@/types/workbench';
import { useImageJobs, runStudioImage, cancelStudioImage } from '@/store/imageJobs';
import { generateServerImage, listServerImageModels, recoverServerImage, ImageRecovery, type ServerImageModel } from '@/api/serverImages';
import { useAuthStore } from '@/store/authStore';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { DEFAULT_IMAGE_SIZE, imageOutputFields, requireImageOutputModel, type ImageOutputOptions, type ImageSize } from '@/services/imageGeneration';

type Props = { disabled?: boolean; contextKey: string; requestPrompt?: string; size?: ImageSize; referenceImages?: WorkImage[] } & ({ output?: undefined; onImage: (image: WorkImage) => void } | { output: ImageOutputOptions; onImage: (image: GeneratedWorkImage) => void });

export function ImageGenerator({ onImage, disabled = false, contextKey, requestPrompt, size = DEFAULT_IMAGE_SIZE, referenceImages = [], output }: Props) {
  const profiles = useWorkbenchStore(state => state.profiles), unlocked = useWorkbenchStore(state => state.unlocked);
  const candidates = profiles.filter(item => item.imageModel);
  const userId = useAuthStore(state => state.user?.id), capture = useWorkbenchFence();
  const candidateCount = candidates.length;
  const [profileId, setProfileId] = useState(''), [localPrompt, setPrompt] = useState(''), [consent, setConsent] = useState(false);
  const prompt = requestPrompt ?? localPrompt;
  const [serverModels, setServerModels] = useState<ServerImageModel[]>([]), [serverModelId, setServerModelId] = useState('');
  const [localBusy, setBusy] = useState(false), [error, setError] = useState('');
  const job = useImageJobs(s => output ? s[contextKey] : undefined);
  const [fallback, setFallback] = useState('');
  const [recovery, setRecovery] = useState<ImageRecovery>();
  const busy = localBusy || Boolean(job?.controller || job?.saving);
  const backup = serverModels[serverModels.findIndex(m => m.id === serverModelId) + 1];
  const active = useRef<AbortController | null>(null);
  const chosen = candidates.find(item => item.id === profileId) ?? candidates[0];
  const useServer = profileId.startsWith('server:');
  const model = useServer ? serverModels.find(m => m.id === serverModelId)?.model ?? '' : chosen?.imageModel ?? '';
  const serverRoute = (endpoint: string) => JSON.stringify(['server', getAccountServer(), userId, endpoint]);
  const route = useServer ? serverRoute(serverModelId) : JSON.stringify([chosen?.mode, chosen?.baseUrl, chosen?.id, chosen?.mode === 'relay' && getAccountServer()]);
  const signature = JSON.stringify([chosen, serverModelId, serverModels, contextKey, unlocked, userId, requestPrompt, size.width, size.height, disabled, referenceImages.map(image => image.name), output, profileId]);
  const plan = useImagePreflight(referenceImages, 'edit');
  const ready = !!plan.copies && !job?.unsaved;
  const firstRef = referenceImages[0]?.dataUrl, secondRef = referenceImages[1]?.dataUrl;
  useEffect(() => { if (!unlocked) setPrompt(''); }, [unlocked]);
  useEffect(() => {
    let active = true; const current = capture(); setServerModels([]);
    if (unlocked) void listServerImageModels().then(models => { if (active && current()) { setServerModels(models); setServerModelId(current => models.some(item => item.id === current) ? current : models[0]?.id ?? ''); if (!candidateCount && models.length) setProfileId(current => current.startsWith('server:') ? current : `server:${models[0].id}`); } }).catch(() => { if (active && current()) setServerModels([]); });
    return () => { active = false; };
  }, [candidateCount, unlocked, userId, capture]);
  useEffect(() => { active.current?.abort(); active.current = null; setBusy(false); setConsent(false); setFallback(''); setRecovery(undefined); setError(''); return () => { active.current?.abort(); }; }, [signature, firstRef, secondRef]);
  let outputError = '';
  try { imageOutputFields(output, referenceImages.map(image => image.dataUrl)); requireImageOutputModel(profileId.startsWith('server:') ? serverModels.find(item => item.id === serverModelId)?.model ?? '' : chosen?.imageModel ?? '', output); } catch (reason) { outputError = reason instanceof Error ? reason.message : '输出参数无效。'; }
  async function generate(retry = false) {
    const prepared = plan.copies;
    if (!prepared || busy || disabled || !unlocked) return;
    const owner = 'image:' + contextKey;
    const generateRemote = (signal: AbortSignal, allowed: boolean, report?: (name: string) => void) =>
      scheduleModel({ signal, owner, pool: 'image', remote: true, timeout: 180_000 }, requestSignal =>
        generateServerImage(serverModelId, prompt, allowed, requestSignal, size, prepared, output, fallback || undefined, report));
    if ((!chosen && !useServer) || active.current || job?.unsaved || outputError) return;
    if (output) {
      if (!model) return;
      const info = Promise.all([sha256Text(route), fallback ? sha256Text(serverRoute(fallback)) : undefined]).then(([connection, fallbackConnection]) => ({
        request: { connection, size: output.autoSize ? 'auto' : size.width + 'x' + size.height, format: output.format, references: prepared.length },
        fallbackConnection,
      }));
      setConsent(false); setFallback('');
      await runStudioImage(contextKey, prompt, model, (signal, report) => useServer
        ? generateRemote(signal, consent, report)
        : useWorkbenchStore.getState().generateImage(chosen!.id, prompt, consent, signal, size, prepared, output, owner), info);
      return;
    }
    const current = capture(), controller = new AbortController(); active.current = controller;
    setBusy(true); setError(''); const allowed = consent; setConsent(false); setFallback('');
    try {
      const image = retry && recovery ? await recoverServerImage(recovery.ticket, controller.signal) : useServer
        ? await generateRemote(controller.signal, allowed)
        : await useWorkbenchStore.getState().generateImage(chosen!.id, prompt, allowed, controller.signal, size, prepared, output, owner);
      if (!controller.signal.aborted && current()) {
        if (!output && !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)) throw new Error('此设计器仅支持PNG、JPEG或WebP图片，请在图片工作室生成SVG/GIF。');
        setRecovery(undefined); onImage(image as WorkImage);
      }
    }
    catch (reason) { if (!controller.signal.aborted && reason instanceof ImageRecovery) setRecovery(reason); if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '生图失败。'); }
    finally { if (active.current === controller) { active.current = null; setBusy(false); } }
  }
  return <details className="min-w-0 border border-line p-3"><summary className="cursor-pointer text-sm font-medium">由模型生成图片</summary><div className="mt-3 grid min-w-0 gap-3">
    {!candidates.length && !serverModels.length ? <p className="text-xs text-ink-secondary">请在模型连接中配置本机生图模型，或由部署者配置服务端生图环境变量。</p> : <>
      <label className="work-label">生图连接<select className="work-input" value={profileId.startsWith('server:') ? profileId : chosen?.id ?? ''} disabled={busy || disabled} onChange={event => { const value = event.target.value; setProfileId(value); setFallback(''); if (value.startsWith('server:')) setServerModelId(value.slice('server:'.length)); setConsent(false); }}>{candidates.map(item => <option key={item.id} value={item.id}>{item.name} · {item.imageModel}（{connectionMode(item.mode)}）</option>)}{serverModels.map(item => <option key={`server:${item.id}`} value={`server:${item.id}`}>{item.model}（服务端）</option>)}</select></label>
      {profileId.startsWith('server:') && backup && <label className="flex gap-2 text-xs"><input type="checkbox" disabled={busy} checked={fallback === backup.id} onChange={e => { setFallback(e.target.checked ? backup.id : ''); setConsent(false); }} />仅在主模型明确拒绝时，允许将同一请求发送到备用模型 {backup.model}</label>}
      {requestPrompt === undefined ? <label className="work-label">图片内容主题<textarea className="work-input min-h-20 resize-y" maxLength={1000} value={prompt} disabled={busy || disabled} onChange={event => { setPrompt(event.target.value); setConsent(false); }} placeholder="描述图片主体、风格、构图与色调" /></label> : <p className="text-xs text-ink-secondary">将发送上方可编辑的完整生图提示词，输出 {output?.format === 'gif' && output.autoSize ? 'GIF（帧尺寸自动）' : `${size.width} × ${size.height} 像素`}；修改提示词或构图后需要重新授权。</p>}
      {output && <ImageEvidence route={route} model={model} />}
      {!outputError && <ImagePreflight plan={plan} />}
      <p className="text-xs text-ink-secondary">{referenceImages.length ? (plan.copies === plan.sources ? `本次将直接发送${referenceImages.length}张参考原图及提示词。` : '') + '按图号顺序发送，请使用支持图片编辑的模型。' : '本次使用文字生图。上传参考图片后将使用图片编辑接口。'}</p>
      {(profileId.startsWith('server:') || chosen?.mode !== 'local') && <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={consent} disabled={busy || disabled || !ready || !!outputError} onChange={event => setConsent(event.target.checked)} />允许本次将上述描述{referenceImages.length ? `和${referenceImages.length}张参考图` : ''}发送到所选云端生图模型，可能产生费用</label>}
      <div className="flex flex-wrap gap-2"><button type="button" className="work-command" disabled={!ready || !unlocked || busy || disabled || Boolean(outputError) || !prompt.trim() || (!profileId.startsWith('server:') && chosen?.mode !== 'local' && !consent) || profileId.startsWith('server:') && !consent} onClick={() => void generate()}>{job?.saving ? '正在保存…' : job?.unsaved ? '请先处理待保存结果' : busy ? '正在生成图片…' : '生成图片并放入设计'}</button>{busy && !job?.saving && <button type="button" className="work-command" onClick={() => { if (output) return cancelStudioImage(contextKey); active.current?.abort(); active.current = null; setBusy(false); setError('已停止等待，请核对供应商记录。'); }}>取消生图</button>}</div>
      {busy && <ModelProgress owner={'image:' + contextKey} />}
    </>}
    {job?.message && (!job.unsaved || job.saving) && <p role="status" className="text-sm text-ink-secondary">{job.message}</p>}
    {(job?.recovery || recovery) && <button type="button" className="work-command" disabled={busy} onClick={() => output ? void runStudioImage(contextKey, '', '') : void generate(true)}>只重试下载（不会再次生图）</button>}
    {outputError && <p role="alert" className="text-xs text-danger">{outputError}</p>}{error && <p role="alert" className="text-xs text-danger">{error}</p>}
  </div></details>;
}
