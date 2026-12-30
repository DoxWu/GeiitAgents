import { useState } from 'react';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { batchImages, type ImageReceipt, type ImageStudioTask } from '@/officeTasks/composition';
import { downloadGeneratedWorkImage, downloadImageBatch, imageByteLabel } from '@/services/workbenchImages';
import { discardStudioImages, saveStudioImages, useImageJobs } from '@/store/imageJobs';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { vaultImageBytes } from '@/services/vaultAssets';
import { MAX_VAULT_IMAGE_BYTES } from '@/services/workbenchCapacity';
import type { GeneratedWorkImage } from '@/types/workbench';

type GalleryProps = {
  images: GeneratedWorkImage[];
  label: string;
  receipt?: ImageReceipt;
  historical?: boolean;
  remove?: (index?: number) => void;
};

function Gallery({ images, label, receipt, historical, remove }: GalleryProps) {
  const [selected, select] = useState(0), [notice, setNotice] = useState(''), [zipping, setZipping] = useState(false);
  const capture = useWorkbenchFence();
  const i = Math.min(selected, images.length - 1), image = images[i];
  const multiple = images.length > 1;
  function download() {
    try {
      if (multiple) downloadGeneratedWorkImage(image, i);
      else downloadGeneratedWorkImage(image);
      setNotice('图片下载已开始。');
    } catch { setNotice('图片下载失败，请重试。'); }
  }
  async function downloadAll() {
    const current = capture();
    setZipping(true); setNotice('');
    try {
      await downloadImageBatch(images, current);
      if (current()) setNotice('整批原图下载已开始。');
    } catch { if (current()) setNotice('打包失败，请逐张下载原图。'); }
    finally { if (current()) setZipping(false); }
  }
  return <section aria-label={label} className="grid min-w-0 gap-2 text-xs">
    <div className="flex flex-wrap items-baseline gap-2">
      <strong className="text-sm">{label}{multiple ? ' · ' + (i + 1) + ' / ' + images.length : ''}</strong>
      <span className="text-ink-secondary">{image.mimeType.slice(6).split('+')[0].toUpperCase()} · {imageByteLabel(image.bytes)}</span>
    </div>
    <img className="max-h-96 w-full min-w-0 object-contain" src={image.dataUrl} alt={historical ? '历史版本' : label === '本次结果' ? '模型生成结果' : label} loading={historical ? 'lazy' : 'eager'} />
    {multiple && <div className="grid grid-cols-4 gap-1">{images.map((item, index) =>
      <button key={index} type="button" aria-pressed={i === index} aria-label={'查看第 ' + (index + 1) + ' 张'} onClick={() => { select(index); setNotice(''); }}
        className={'min-w-0 border p-1 hover:bg-muted ' + (i === index ? 'border-current bg-muted' : 'border-line')}>
        <img className="h-16 w-full object-contain" loading="lazy" src={item.dataUrl} alt="" />图 {index + 1}
      </button>)}</div>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className="work-command" onClick={download}>{historical ? '下载此版' : '下载图片'}{multiple ? ' ' + (i + 1) : ''}</button>
      {multiple && <button type="button" disabled={zipping} className="work-command" onClick={() => void downloadAll()}>{zipping ? '正在打包…' : '整批下载 ZIP'}</button>}
      {remove && multiple && <button type="button" className="work-command" disabled={zipping} onClick={() => remove(i)}>移除图 {i + 1}</button>}
      {remove && <button type="button" className="work-command text-danger" disabled={zipping} onClick={() => remove()}>{historical ? '移除此版' : label === '本次结果' ? '移除本次结果' : '放弃未保存图片'}</button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {receipt && <details className="min-w-0 break-words"><summary className="cursor-pointer">实际模型 · {receipt.model} · 查看提示词</summary>
      <p className="mt-1 whitespace-pre-wrap">{receipt.prompt}</p></details>}
  </section>;
}

export function StudioResults({ id, task, result, remove }: {
  id: string; task?: ImageStudioTask; result?: GeneratedWorkImage; remove: (version: number, index?: number) => void;
}) {
  const job = useImageJobs(s => s[id]);
  const pending = job?.unsaved;
  const used = useWorkbenchStore(s => vaultImageBytes(s));
  const required = useWorkbenchStore(s => pending ? vaultImageBytes(s, pending.images) : 0);
  const free = Math.max(0, MAX_VAULT_IMAGE_BYTES - used);
  function discard(index?: number) {
    if (window.confirm((index === undefined ? '放弃这批未保存图片' : '移除未保存的图 ' + (index + 1)) + '？此操作无法撤销。')) discardStudioImages(id, index);
  }
  return <>
    <p className="text-xs text-ink-secondary">图片和模板共享容量：剩余 {imageByteLabel(free)} / 128 MiB
      {pending && !job.saving && <> · 本批另需 {imageByteLabel(Math.max(0, required - used))}
        {required > MAX_VAULT_IMAGE_BYTES && <>，请至少腾出 {imageByteLabel(required - MAX_VAULT_IMAGE_BYTES)}</>}</>}
    </p>
    {pending && !job.saving && <section className="grid min-w-0 gap-3 border border-line p-3">
      <p role="alert" className="text-sm text-danger">{job.message}</p>
      <p className="text-xs">以下 {pending.images.length} 张图片仅在本机内存中，锁库、退出或刷新后会清除。请先下载，或清理空间后保存。</p>
      <button type="button" className="work-command justify-self-start" onClick={() => void saveStudioImages(id)}>重试保存（不再生图）</button>
      <Gallery label="待保存结果" images={pending.images} remove={discard} receipt={{ createdAt: pending.createdAt, model: job.model, prompt: job.prompt }} />
    </section>}
    {result && <Gallery label="本次结果" key={task?.receipt?.createdAt ?? 'legacy'} images={batchImages(result, task?.receipt)} receipt={task?.receipt} remove={task?.draft.result && !job?.saving && !job?.controller ? index => remove(0, index) : undefined} />}
    {!!task?.versions?.length && <details className="min-w-0"><summary className="cursor-pointer text-sm">历史版本（{task.versions.length}）</summary>
      {task.versions.map((v, i) => <details key={v.createdAt + ':' + i} className="mt-2 min-w-0 border border-line p-2">
        <summary className="cursor-pointer text-sm">历史 {i + 1} · {new Date(v.createdAt).toLocaleString()} · {(v.additionalImages?.length ?? 0) + 1} 张</summary>
        <Gallery label={'历史 ' + (i + 1)} historical images={batchImages(v.image, v)} receipt={v} remove={!job?.saving && !job?.controller ? index => remove(i + 1, index) : undefined} />
      </details>)}
    </details>}
  </>;
}
