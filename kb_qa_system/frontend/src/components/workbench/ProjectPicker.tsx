import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { EditorProject, ProjectKind, WorkImage } from '@/types/workbench';
import { useWorkbenchStore } from '@/store/workbenchStore';

const empty: WorkImage[] = [];
export function useProject<T extends object>(kind: ProjectKind, title: string, content: T, images: WorkImage[] | undefined,
  restore: (content: T, images: WorkImage[]) => void, reset: () => void, enabled = true) {
  const store = useWorkbenchStore();
  const { unlocked, updateProject } = store;
  const [id, setId] = useState(() => crypto.randomUUID() as string);
  const [error, setError] = useState('');
  const saved = (store.editorProjects ?? []).filter(item => item.kind === kind);
  const previous = useRef<{ content: string; images: WorkImage[] }>();
  const serialized = JSON.stringify(content);
  const originals = images ?? empty;
  useLayoutEffect(() => {
    if (!unlocked || !enabled) { previous.current = undefined; return; }
    const old = previous.current;
    previous.current = { content: serialized, images: originals };
    if (!old || (old.content === serialized && originals.length === old.images.length && originals.every((v, i) => v.dataUrl === old.images[i].dataUrl))) return;
    try {
      updateProject(id, { id, kind, updatedAt: new Date().toISOString(), title: title.trim().slice(0, 120) || '未命名', content: serialized, images: originals });
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : '草稿未保存。'); }
  }, [id, serialized, originals, title, kind, enabled, unlocked, updateProject]);
  const fresh = useCallback(() => { previous.current = undefined; setError(''); setId(crypto.randomUUID()); }, []);
  function load(project: EditorProject) {
    try {
      restore(JSON.parse(project.content), project.images);
      previous.current = undefined; setId(project.id); setError('');
    } catch { setError('草稿无法读取，原记录已保留。'); }
  }
  function saveCopy(nextTitle: string, nextContent: T, nextImages: WorkImage[] = originals) {
    const copy: EditorProject = { id: crypto.randomUUID(), kind, title: nextTitle.trim().slice(0, 120) || '未命名',
      updatedAt: new Date().toISOString(), content: JSON.stringify(nextContent), images: nextImages };
    updateProject(copy.id, copy);
    load(copy);
  }
  const current = saved.find(p => p.id === id);
  const picker = <div className="grid min-w-0 gap-1"><div className="flex flex-wrap items-center gap-2">
    <select className="work-input min-w-0 flex-1" aria-label="本机加密草稿" value={current?.id ?? ''} onChange={e => { const p = saved.find(v => v.id === e.target.value); if (p) load(p); }}>
      <option value="" disabled>本机草稿 · {saved.length}</option>
      {saved.map(p => <option key={p.id} value={p.id}>{p.title} · {new Date(p.updatedAt).toLocaleString()}</option>)}
    </select>
    <button type="button" className="work-command" onClick={() => { fresh(); reset(); }}>新草稿</button>
    {current && <button type="button" className="work-command" onClick={() => { if (window.confirm('删除这份本机草稿？')) { store.updateProject(id); fresh(); reset(); } }}>删除草稿</button>}
  </div>{error && <p role="alert" className="text-sm text-danger">{error}</p>}</div>;
  return { id, picker, fresh, load, saveCopy, saved };
}
