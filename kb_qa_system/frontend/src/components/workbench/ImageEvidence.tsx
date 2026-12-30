import { useEffect, useState } from 'react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { sha256Text } from '@/officeTasks/document';
import { batchImages } from '@/officeTasks/composition';
import { ImageSizeLabel } from './ImagePreflight';

export function ImageEvidence({ route, model }: { route: string; model: string }) {
  const tasks = useWorkbenchStore(s => s.imageTasks);
  const [key, setKey] = useState<{ route: string; digest: string }>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let current = true;
    if (model) void sha256Text(route).then(digest => { if (current) setKey({ route, digest }); }).catch(() => {});
    return () => { current = false; };
  }, [route, model]);
  if (!key || key.route !== route || !model) return null;
  const samples = tasks.flatMap(t => [
    { receipt: t.receipt, images: batchImages(t.draft.result, t.receipt) },
    ...(t.versions ?? []).map(v => ({ receipt: v, images: batchImages(v.image, v) })),
  ]).flatMap(({ receipt, images }) => receipt?.request?.connection === key.digest && receipt.model === model
    ? [{ request: receipt.request, date: receipt.createdAt, images }] : [])
    .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
    .filter((sample, index, records) => records.findIndex(r => r.date === sample.date) === index).slice(0, 5);
  if (!samples.length) return null;
  return <details className="min-w-0 text-xs" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer">此连接的近期出图记录 · {model}</summary>
    {open && <ul className="mt-2 grid gap-2">{samples.map(({ request: r, images, date }) =>
      <li key={date} className="grid min-w-0 gap-1 border-t border-line pt-2">
        <span>{new Date(date).toLocaleString()} · {r.recovered ? '重试下载成功' : '同步返回'} · {r.references ? r.references + ' 张参考图' : '文字生图'}</span>
        <span className="text-ink-secondary">请求：{r.size === 'auto' ? '自动尺寸' : r.size.replace('x', ' × ')} · {r.format === 'png' ? '普通图片' : r.format.toUpperCase()}</span>
        {images.map((image, i) => <span key={i}>收到图 {i + 1}：<ImageSizeLabel image={image} /></span>)}
      </li>)}</ul>}
  </details>;
}
