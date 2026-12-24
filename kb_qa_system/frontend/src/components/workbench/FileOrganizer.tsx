import { Hint } from './Hint';
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FolderOpen, RefreshCw, Undo2 } from 'lucide-react';
import type { OrganizerDirectoryHandle } from '@/fileOrganizer/apply';
import { makeRenamePlan, planMarkdown, type LocalFileEntry, type RenamePlan } from '@/fileOrganizer/plan';
import { assertRunDirectories, undoPlan, type OrganizerRun } from '@/fileOrganizer/history';
import { pickOrganizerDirectory } from '@/fileOrganizer/directory';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { MAX_PREVIEW_ENTRIES } from '@/fileOrganizer/limits';
import { destinationNames as listDestinationNames, listDirectory, localEntry, recheckPending } from '@/fileOrganizer/preview';
import { splitBatches } from '@/fileOrganizer/plan';
import { FilePlanPreview } from './FilePlanPreview';
import { FileTextEditor } from './FileTextEditor';
import { selectOrganizerHistory } from '@/fileOrganizer/historyView';
import { useFileHistory } from './useFileHistory';
import { FileChangeList, FileHistoryControls, FileHistoryDetails } from './FileHistoryControls';
const FileTextBatch = lazy(() => import('./FileTextBatch').then(m => ({ default: m.FileTextBatch })));

function download(content: string, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a'); link.href = url; link.download = name; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
const statuses: Record<OrganizerRun['status'], string> = { running: '执行中', succeeded: '已完成', failed: '未应用或已回滚', interrupted: '中断待核验', 'needs-attention': '需要人工检查', undone: '已撤销' };
export type FileRestoreTarget = { kind: 'organize' | 'edit' | 'draft'; id: string };
export function FileOrganizer({ target }: { target?: FileRestoreTarget } = {}) {
  const [tab, setTab] = useState<'organize' | 'edit' | 'batch'>(target && target.kind !== 'organize' ? 'edit' : 'organize');
  const busy = useWorkbenchStore(state => state.organizerBusy);
  return <div className="flex min-h-0 flex-1 flex-col"><div className="flex flex-wrap gap-2 border-b border-line px-4 py-2" role="tablist" aria-label="文件操作">
    <button role="tab" aria-selected={tab === 'organize'} className="work-command" disabled={busy} onClick={() => setTab('organize')}>名称与位置整理</button>
    <button role="tab" aria-selected={tab === 'edit'} className="work-command" disabled={busy} onClick={() => setTab('edit')}>文本内容编辑</button>
    <button role="tab" aria-selected={tab === 'batch'} className="work-command" disabled={busy} onClick={() => setTab('batch')}>批量文本编辑</button>
  </div>{tab === 'organize' ? <RenameFiles restoreId={target?.kind === 'organize' ? target.id : undefined} /> : tab === 'edit' ? <FileTextEditor target={target} /> : <Suspense fallback={<p className="p-4">正在加载批量编辑…</p>}><FileTextBatch /></Suspense>}</div>;
}
function RenameFiles({ restoreId }: { restoreId?: string }) {
  const store = useWorkbenchStore();
  const original = store.organizerRuns.find(run => run.id === restoreId);
  const history = useFileHistory(store.organizerRuns, selectOrganizerHistory);
  const [files, setFiles] = useState<LocalFileEntry[]>([]), [prefix, setPrefix] = useState('归档');
  const [plan, setPlan] = useState<RenamePlan[]>([]), [undoOf, setUndoOf] = useState<string>();
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [loading, setLoading] = useState(false);
  const [directory, setDirectory] = useState<OrganizerDirectoryHandle | null>(null);
  const [destination, setDestination] = useState<OrganizerDirectoryHandle | null>(null), [moving, setMoving] = useState(!!original?.destinationName), [preserveNames, setPreserveNames] = useState(true);
  const [destinationNames, setDestinationNames] = useState<string[]>([]);
  const grants = useRef(new Set<OrganizerDirectoryHandle>());
  const input = useRef<HTMLInputElement>(null), mounted = useRef(false), selection = useRef(0);
  useEffect(() => { mounted.current = true; const token = selection, handles = grants.current; return () => { mounted.current = false; token.current++; for (const handle of handles) handle.release?.(); handles.clear(); }; }, []);
  const busy = loading || store.organizerBusy;
  const [excluded, setExcluded] = useState(new Set<RenamePlan>());
  const [inspection, setInspection] = useState<{ id: string; details: Map<string, string> }>();
  const [progress, setProgress] = useState('');
  const stopped = useRef(false);
  const ready = useMemo(() => plan.filter(item => item.status === 'ready' && !excluded.has(item)), [plan, excluded]);
  const batches = useMemo(() => splitBatches(ready), [ready]);
  const oversized = files.length > MAX_PREVIEW_ENTRIES || destinationNames.length > MAX_PREVIEW_ENTRIES;
  const targetFull = !!destination && !undoOf && destinationNames.length + ready.length > MAX_PREVIEW_ENTRIES;
  function resetPlan() { setExcluded(new Set()); setInspection(undefined); setPlan([]); setUndoOf(undefined); setError(''); setNotice(''); }
  function release(handle: OrganizerDirectoryHandle | null) { if (handle && grants.current.delete(handle)) handle.release?.(); }
  function load(list: FileList) {
    selection.current++; release(directory); release(destination); setDirectory(null); setDestination(null); setDestinationNames([]); setMoving(false); setFiles([]); resetPlan();
    if (list.length > MAX_PREVIEW_ENTRIES) { setError('请选择不超过 50,000 个文件以生成完整清单。'); return; }
    setFiles(Array.from(list, localEntry));
  }
  async function pickDirectory(target = false) {
    resetPlan();
    if (target) { release(destination); setDestination(null); setDestinationNames([]); }
    else { release(directory); setDirectory(null); setFiles([]); }
    const epoch = ++selection.current; setLoading(true);
    let handle: OrganizerDirectoryHandle | undefined;
    try {
      handle = await pickOrganizerDirectory();
      if (original) {
        const identity = target ? original.destinationIdentity : original.directoryIdentity;
        const name = target ? original.destinationName : original.directoryName;
        if (identity ? identity !== handle.identity : name !== handle.name) throw new Error('目录与恢复记录不符，请重新选择。');
        if (!identity && !window.confirm('请确认这是记录中的目录“' + name + '”。同名目录未必是原目录。')) throw new DOMException('已取消', 'AbortError');
      }
      const other = target ? directory : destination;
      if (other && (other === handle || other.isSameEntry && await other.isSameEntry(handle))) throw new Error('源目录与目标目录不能相同。');
      const result = target ? { files: [], stages: 0 } : await listDirectory(handle, () => epoch === selection.current);
      const names = await listDestinationNames(target ? handle : destination, () => selection.current === epoch);
      if (mounted.current && selection.current === epoch) {
        grants.current.add(handle);
        setDestinationNames(names);
        if (target) setDestination(handle);
        else { setDirectory(handle); setFiles(result.files); }
        if (result.stages) setNotice('此目录有 ' + result.stages + ' 个整理暂存文件。请先核对历史执行记录，勿直接删除副本。');
      } else handle.release?.();
    } catch (e) { handle?.release?.(); if (mounted.current && selection.current === epoch && (e as DOMException).name !== 'AbortError') setError(e instanceof Error ? e.message : '无法读取目录。'); }
    finally { if (mounted.current && selection.current === epoch) setLoading(false); }
  }
  async function reload() {
    if (!directory) return;
    const epoch = ++selection.current; setLoading(true); resetPlan();
    try {
      const result = await listDirectory(directory, () => epoch === selection.current);
      const names = await listDestinationNames(destination, () => selection.current === epoch);
      if (mounted.current && epoch === selection.current) {
        setFiles(result.files); setDestinationNames(names);
        setNotice(result.stages ? '目录中仍有 ' + result.stages + ' 个暂存副本，请核对历史。' : '目录已重新读取。');
      }
    }
    catch (e) { if (mounted.current) { setFiles([]); setError(e instanceof Error ? e.message : '目录读取失败。'); } }
    finally { if (mounted.current) setLoading(false); }
  }
  function build() {
    resetPlan();
    if (!files.length) { setError(directory ? '请重新读取目录后再生成清单。' : '请先选择文件或目录。'); return; }
    if (moving && !destination) { setError('请先选择目标目录。'); return; }
    const rows = makeRenamePlan(files, prefix, moving ? destinationNames : undefined, moving && preserveNames);
    setPlan(directory ? rows : rows.map(item => item.status === 'ready'
      ? { ...item, status: 'permission', reason: '仅预览，请选择可整理目录后重新生成' } : item));
  }
  async function recheck() {
    if (!directory || busy || undoOf) return;
    const epoch = selection.current;
    setLoading(true); setError('');
    try {
      const result = await listDirectory(directory, () => epoch === selection.current);
      const names = await listDestinationNames(destination, () => selection.current === epoch);
      if (epoch !== selection.current) return;
      const checked = recheckPending(plan, result.files, destination ? names : undefined);
      setDestinationNames(names);
      setPlan(checked); setExcluded(new Set(checked.filter((_, index) => excluded.has(plan[index]))));
      setNotice('已复查原清单。未执行任何变更，请核对勾选项。');
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '复查失败。'); }
    finally { if (mounted.current) setLoading(false); }
  }
  async function apply() {
    if (!directory || !ready.length || busy || targetFull || oversized) return;
    const epoch = selection.current;
    stopped.current = false;
    const active = () => mounted.current && epoch === selection.current && useWorkbenchStore.getState().unlocked;
    const completed = new Set<RenamePlan>(), warnings = new Set<string>();
    let current: RenamePlan[] = [], count = 0;
    setLoading(true); setError(''); setNotice('');
    try {
      for (const batch of batches) {
        if (!active()) return;
        if (stopped.current) throw new Error('已停止后续批次。');
        current = batch;
        setProgress('正在处理第 ' + (count + 1) + '/' + batches.length + ' 批 · 已完成 ' + completed.size + ' 个文件');
        const id = destination ? await store.runFileOrganizer(directory, batch, undoOf, destination) : await store.runFileOrganizer(directory, batch, undoOf);
        if (!active()) return;
        const run = useWorkbenchStore.getState().organizerRuns.find(item => item.id === id);
        run?.warnings?.forEach(text => warnings.add(text));
        batch.forEach(item => completed.add(item)); count++; current = [];
        setPlan(plan.map(item => completed.has(item) ? { ...item, status: 'completed' } : item));
        if (run?.retainedFiles?.length && count < batches.length) throw new Error('暂存副本未清理，已暂停后续批次，请查看历史。');
      }
      setUndoOf(undefined);
      setNotice((undoOf ? '撤销已完成。' : '整理已完成。') + count + ' 批，共 ' + completed.size + ' 个文件。' + ([...warnings].join(' ') || '各批记录已保存到本机加密库。'));
      if (undoOf) setPlan([]);
    } catch (e) {
      if (active()) {
        const pending = new Set(current);
        setError('已完成 ' + count + ' 批、' + completed.size + ' 个文件。' + (e instanceof Error ? e.message : '操作失败，请核对目录和历史。'));
        setPlan(undoOf ? [] : plan.map(item => completed.has(item) ? { ...item, status: 'completed' }
          : pending.has(item) ? { ...item, status: 'review', reason: '本批中止，请先核验历史或复查' } : item));
        setUndoOf(undefined);
      }
    } finally {
      if (mounted.current && epoch === selection.current) {
        // The pre-write directory listing is stale. Never use it to build a new plan.
        setFiles([]);
        if (destination && !undoOf) setDestinationNames([...destinationNames, ...Array.from(completed, item => item.target)]);
        setProgress(''); setLoading(false);
      }
    }
  }
  async function inspect(run: OrganizerRun) {
    if (!directory) return;
    setError(''); setNotice('');
    try {
      const details = destination ? await store.inspectOrganizerRun(directory, run.id, destination) : await store.inspectOrganizerRun(directory, run.id);
      if (mounted.current) { setInspection({ id: run.id, details }); setNotice('目录核验完成，请查看该记录状态。本次未修改目录。'); }
    }
    catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '核验失败。'); }
  }
  function previewUndo(run: OrganizerRun) {
    if (!directory) return;
    resetPlan();
    try {
      assertRunDirectories(run, directory, destination ?? undefined);
      setPlan(undoPlan(run)); setUndoOf(run.id);
      if (destination) { setDirectory(destination); setDestination(directory); setFiles([]); setDestinationNames([]); }
    } catch (e) { setError(e instanceof Error ? e.message : '请重新选择记录中的目录。'); }
  }
  async function swapDirectories() {
    if (!directory || !destination) return;
    const epoch = ++selection.current; resetPlan(); setLoading(true);
    try {
      const result = await listDirectory(destination, () => epoch === selection.current);
      const names = await listDestinationNames(directory, () => selection.current === epoch);
      if (mounted.current && selection.current === epoch) { setDirectory(destination); setDestination(directory); setFiles(result.files); setDestinationNames(names); }
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '无法交换目录。'); }
    finally { if (mounted.current) setLoading(false); }
  }
  return <section className="flex min-h-0 flex-1 flex-col" aria-label="文件整理">
    <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3"><FolderOpen size={17} /><strong>文件整理</strong><span className="text-xs text-ink-secondary">预览变更、应用、核验与撤销</span></div>
    {original && <div className="flex flex-wrap items-center gap-2 break-all bg-muted p-3 text-sm">
      恢复核对：{original.directoryName}{original.destinationName && ' → ' + original.destinationName} · {original.changes.length} 项
      <button className="work-command" disabled={busy || !directory || !!original.destinationName !== !!destination} onClick={() => void inspect(original)}>核验这条整理记录</button>
      {inspection?.id === original.id && statuses[original.status]}
    </div>}
    <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-6"><div className="mx-auto max-w-5xl">
      <div><Hint label="本机文件整理">仅处理明确选择的平面目录，不进入子目录、不上传文件内容。每批最多 500 个文件、256 MiB，单文件最多 64 MiB。采用复制校验后删除源文件，文件修改时间可能变化。操作期间请勿用其他程序编辑目录；发生故障时保留恢复副本。当前环境不支持目录写入时可导出清单。</Hint></div>
      <fieldset disabled={busy} className="mt-5">
        <div className="flex flex-wrap gap-2"><button className="work-command" onClick={() => input.current?.click()}>选择文件生成清单</button><button className="work-command" onClick={() => void pickDirectory()}>选择可整理目录</button><button className="work-command" disabled={!directory} onClick={() => void reload()}>重新读取目录</button>
          <input ref={input} hidden type="file" multiple aria-label="选择待整理文件" onChange={event => { if (event.target.files) load(event.target.files); event.target.value = ''; }} /></div>
        <p className="mt-3 break-all text-sm">{directory ? '当前可写目录：' + (directory.name || '所选目录') : '当前为只读清单，无可写目录。'}</p>
        <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={moving} onChange={event => { setMoving(event.target.checked); release(destination); setDestination(null); setDestinationNames([]); resetPlan(); }} />移动到另一个目录</label>
        {moving && <div className="mt-3 space-y-3 text-sm"><div className="flex flex-wrap gap-2"><button className="work-command" onClick={() => void pickDirectory(true)}>选择目标目录</button><button className="work-command" disabled={!directory || !destination} onClick={() => void swapDirectories()}>交换源/目标目录</button></div><p className="break-all">目标目录：{destination?.name || '尚未选择'}</p><label className="flex items-center gap-2"><input type="checkbox" checked={preserveNames} onChange={event => { setPreserveNames(event.target.checked); resetPlan(); }} />保留原文件名</label></div>}
        <div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]"><label className="work-label">文件名前缀<input className="work-input" disabled={moving && preserveNames} maxLength={40} value={prefix} onChange={event => { setPrefix(event.target.value); resetPlan(); }} /></label><button className="work-command self-end bg-brand text-white" disabled={oversized} onClick={build}><RefreshCw size={16} />生成变更清单</button></div>
      </fieldset>
      {oversized && <p role="alert" className="mt-2 text-sm text-danger">目录超过 50,000 个条目，目前只能核验历史。请先检查暂存副本，减少条目后重新读取。</p>}
      {progress && <div className="mt-3 flex flex-wrap items-center gap-2"><span role="status">{progress}</span>
        <button className="work-command" onClick={() => { stopped.current = true; store.cancelFileOrganizer(); }}>停止整理并恢复当前批</button></div>}
      {error && <p role="alert" className="mt-3 break-words text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="mt-3 break-words text-sm">{notice}</p>}
      {store.storageError && <div className="mt-3 text-sm text-danger"><p>{store.storageError}文件可能已经变更，请勿重复执行。</p><button className="work-command" disabled={busy} onClick={() => void store.retryStorage().catch(e => setError(e instanceof Error ? e.message : '保存失败。'))}>重试本机保存</button></div>}
      <p className="mt-4 text-sm">{plan.length ? '清单共 ' + plan.length + ' 项 · 已勾选 ' + ready.length + ' 个可整理 · ' + batches.length + ' 批' : '已选择 ' + files.length + ' 个文件'}</p>
      {plan.length > 0 && <section aria-label="整理计划" className="mt-4">
        {moving && <p className="break-all text-sm">移动方向：{directory?.name} → {destination?.name}。暂存副本放在源目录；目标校验后才删除源文件。</p>}
        {undoOf && <p className="text-sm">正在预览撤销：跨目录记录已交换移动方向，请核对上述目录。恢复文件位置及名称，内容必须与摘要一致，原文件名不能被占用。</p>}
        <FilePlanPreview plan={plan} busy={busy} excluded={excluded} onChange={setExcluded} undo={!!undoOf} />
        {batches.length > 1 && <p className="mt-3 text-xs text-ink-secondary">每批最多 500 个、256 MiB，逐批保存。停止或失败时保留已完成批次，可从历史分别核验和撤销。</p>}
        {targetFull && <p className="mt-2 text-sm text-danger">移动后目标目录会超过 50,000 个条目，请减少勾选或更换目标目录。</p>}
        {batches.length > 100 - store.organizerRuns.length && <p className="mt-2 text-sm text-danger">剩余历史容量 {100 - store.organizerRuns.length} 批，请减少勾选或导出并清理旧记录。</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="work-command" onClick={() => download(planMarkdown(plan.map(item => excluded.has(item) ? { ...item, status: 'skipped', reason: '未勾选' } : item)), '文件整理变更清单.md', 'text/markdown;charset=utf-8')}><Download size={16} />导出清单</button>
          {directory && !undoOf && plan.some(item => item.status === 'review' || item.status === 'completed') &&
            <button className="work-command" disabled={busy} onClick={() => void recheck()}>复查未完成项</button>}
          <button className="work-command bg-brand text-white" disabled={busy || oversized || targetFull || !directory || !ready.length || !store.unlocked || !!store.storageError || batches.length > 100 - store.organizerRuns.length} onClick={() => void apply()}>{undoOf ? '确认撤销所选目录中的变更' : batches.length > 1 ? '按顺序应用 ' + batches.length + ' 批' : '应用可整理项目'}</button>
        </div>
      </section>}
      <section className="mt-6 border-t border-line pt-4" aria-label="整理历史">
        <h2 className="font-semibold">本机整理历史</h2><p className="mt-2 text-xs text-ink-secondary">记录加密保存文件名、摘要和暂存位置，不保存文件内容或目录权限。重开后请重新选择原目录；中断记录先核验，不自动重放。导出记录为明文。</p>
        {!store.organizerRuns.length && <p className="mt-3 text-sm">暂无整理记录</p>}
        <FileHistoryControls {...history} label="整理历史" statuses={statuses} busy={busy} />
        {history.rows.map(run => <FileHistoryDetails key={run.id} summary={<>{run.kind === 'undo' ? '撤销' : '整理'} · {run.directoryName}{run.destinationName ? ' → ' + run.destinationName : ''} · {statuses[run.status]} · {new Date(run.createdAt).toLocaleString()}</>}>{() => <>
          <p className="mt-2 break-all text-xs">核验时选择源目录：{run.directoryName}{run.destinationName ? '；目标目录：' + run.destinationName : '（目录内整理）'}。预览撤销前也按此顺序选择，随后自动交换移动方向。暂存文件位于记录的源目录。</p>
          <p className="mt-2 text-xs">记录 {run.id}</p>{run.error && <p className="mt-2 text-sm text-danger">{run.error}</p>}{run.warnings?.map(warning => <p className="mt-2 text-sm" key={warning}>{warning}</p>)}
          {!!run.retainedFiles?.length && <p className="mt-2 break-all text-sm">保留副本：{run.retainedFiles.join('、')}</p>}
          <FileChangeList items={run.changes} render={item => <li className="mt-2 break-all" key={item.source}>{item.source} → {item.target}{inspection?.id === run.id && <strong className="ml-2">{inspection.details?.get(item.source)}</strong>}<br />SHA-256：{item.sha256}<br />暂存位置（成功后通常已清理）：{item.stage}</li>} />
          <div className="mt-3 flex flex-wrap gap-2">
            <button className="work-command" disabled={busy || oversized || !directory || !!run.destinationName !== !!destination || run.kind === 'undo' || run.status !== 'succeeded'} onClick={() => previewUndo(run)}><Undo2 size={15} />预览撤销</button>
            <button className="work-command" disabled={busy || !directory || run.status === 'undone'} onClick={() => void inspect(run)}>核验目录</button>
            <button className="work-command" onClick={() => download(JSON.stringify(run, null, 2), '整理记录-' + run.id + '.json', 'application/json;charset=utf-8')}>导出记录</button>
            <button className="work-command" disabled={busy || ['running', 'interrupted', 'needs-attention'].includes(run.status) || !!run.retainedFiles?.length} onClick={() => { if (window.confirm('删除此历史记录后无法通过它撤销。继续？')) void store.removeOrganizerRun(run.id).catch(e => setError(e instanceof Error ? e.message : '删除失败。')); }}>删除记录</button>
          </div>
        </>}</FileHistoryDetails>)}
      </section>
    </div></div>
  </section>;
}
