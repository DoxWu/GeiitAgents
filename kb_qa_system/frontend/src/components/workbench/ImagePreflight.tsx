import { useState } from 'react';
import { imageByteLabel, MAX_IMAGES_PER_MESSAGE } from '@/services/workbenchImages';
import type { GeneratedWorkImage } from '@/types/workbench';
import type { useImagePreflight } from '@/hooks/useImagePreflight';

export function ImageSizeLabel({ image }: { image: GeneratedWorkImage }) {
  const [size, setSize] = useState<{ url: string; label: string }>();
  return <span title={image.bytes.toLocaleString() + ' 字节'}>
    <img alt="" hidden src={image.dataUrl} onLoad={e => {
      const { naturalWidth, naturalHeight } = e.currentTarget;
      setSize({ url: image.dataUrl, label: naturalWidth + ' × ' + naturalHeight });
    }} />
    {size?.url === image.dataUrl ? size.label + ' · ' : ''}{image.mimeType.slice(6).split('+')[0].toUpperCase()} · {imageByteLabel(image.bytes)}
  </span>;
}

export function ImagePreflight({ plan, pages }: { plan: ReturnType<typeof useImagePreflight>; pages?: number[] }) {
  const { sources, copies, error, omitted, editing } = plan;
  if (!sources.length) return omitted ? <p className="text-xs text-ink-secondary">仅文字 · 不发送图片内容（共 {omitted} 张）</p> : null;
  if (error) return <p role="alert" className="text-xs text-danger">{error}</p>;
  if (!copies) return <p role="status" className="text-xs">正在本机准备图片副本…</p>;
  const resized = copies.some((copy, i) => copy !== sources[i]);
  return <details className="min-w-0 break-words border border-line p-2 text-xs" open={resized || undefined}>
    <summary className="cursor-pointer">
      {editing ? '生图参考图' : '视觉输入'} · 将发送 {copies.length} 张{resized ? '（含本机缩放副本）' : '原图'} · {imageByteLabel(copies.reduce((n, image) => n + image.bytes, 0))}
      {omitted > 0 && ' · 仅发前 ' + MAX_IMAGES_PER_MESSAGE + ' 张，另 ' + omitted + ' 张不发送图片内容'}
    </summary>
    <ol className="mt-2 grid min-w-0 gap-2">
      {copies.map((copy, i) => <li key={i} className="grid min-w-0 gap-1">
        <span className="truncate" title={sources[i].name}>图 {i + 1}{pages?.[i] && ' · 第 ' + pages[i] + ' 页'} · {sources[i].name}</span>
        {copy !== sources[i] && <span className="text-ink-secondary">原图：<ImageSizeLabel image={sources[i]} /></span>}
        <span>发送：<ImageSizeLabel image={copy} /></span>
      </li>)}
    </ol>
  </details>;
}
