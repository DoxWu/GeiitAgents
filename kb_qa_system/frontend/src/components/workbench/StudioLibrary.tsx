import { useWorkbenchStore } from '@/store/workbenchStore';
import type { WorkImage } from '@/types/workbench';

export function StudioLibrary({ onImage, disabled }: { onImage: (image: WorkImage) => void; disabled?: boolean }) {
  const { imageTasks: tasks } = useWorkbenchStore();
  const options = (tasks ?? []).flatMap(task => [task.draft.result, ...(task.versions ?? []).map(v => v.image)]
    .flatMap((image, i) => image && ['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)
      ? [{ id: task.id + ':' + i, image: image as WorkImage, name: task.name + (i ? ' · 历史 ' + i : '') }] : []));
  if (!options.length) return null;
  return <details className="min-w-0 border border-line p-2 text-sm"><summary className="cursor-pointer">从本机图片工作室选图 · {options.length}</summary>
    <div className="mt-2 grid max-h-64 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">{options.map(({ id, image, name }) => <button type="button" key={id} disabled={disabled} className="min-w-0 border border-line p-1 text-xs hover:bg-muted" title={name} onClick={() => onImage(image)}>
      <img alt="" loading="lazy" className="h-20 w-full object-contain" src={image.dataUrl}/><span className="block truncate">{name}</span>
    </button>)}</div></details>;
}
