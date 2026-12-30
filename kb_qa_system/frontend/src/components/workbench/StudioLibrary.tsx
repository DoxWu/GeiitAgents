import { useMemo, useState } from 'react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { studioPictures } from '@/officeTasks/composition';
import type { WorkImage } from '@/types/workbench';

const PAGE_SIZE = 12;

export function StudioLibrary({ onImage, disabled }: { onImage: (image: WorkImage) => void; disabled?: boolean }) {
  const { imageTasks: tasks } = useWorkbenchStore();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const options = useMemo(() => studioPictures(tasks ?? []), [tasks]);
  if (!options.length) return null;
  const needle = query.trim().toLowerCase();
  const filtered = needle ? options.filter(item => item.name.toLowerCase().includes(needle)) : options;
  const last = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const current = Math.min(last, page);
  return <details className="min-w-0 border border-line p-2 text-sm" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer">从本机图片工作室选图 · {options.length}</summary>
    {open && <>
      {(options.length > PAGE_SIZE || query) && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
        <input type="search" aria-label="搜索图片任务" className="work-input min-w-0 flex-1" placeholder="输入任务名或历史版本" maxLength={120}
          value={query} onChange={e => { setQuery(e.target.value); setPage(0); }}
          onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />
        {last > 0 && <>
          <button type="button" disabled={!current} className="work-command" onClick={() => setPage(current - 1)}>上一页</button>
          <span>{current + 1} / {last + 1}</span>
          <button type="button" disabled={current >= last} className="work-command" onClick={() => setPage(current + 1)}>下一页</button>
        </>}
      </div>}
      {!filtered.length && <p className="mt-2 text-xs">没有匹配的图片任务。</p>}
      <div key={current + ':' + query} className="mt-2 grid max-h-64 grid-cols-2 gap-2 overflow-y-auto sm:grid-cols-3">
        {filtered.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE).map(({ id, image, name }) => <button type="button" key={id} disabled={disabled} className="min-w-0 border border-line p-1 text-xs hover:bg-muted" title={name} onClick={() => onImage(image)}>
          <img alt="" loading="lazy" className="h-20 w-full object-contain" src={image.dataUrl}/><span className="block truncate">{name}</span>
        </button>)}
      </div>
    </>}
  </details>;
}
