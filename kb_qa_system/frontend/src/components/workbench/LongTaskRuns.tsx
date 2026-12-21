import { useEffect, useRef, useState } from 'react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { TaskRun, TaskStatus, WorkArtifact } from '@/types/workbench';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { artifactSeries } from '@/officeTasks/artifactSeries';

const statuses: Record<TaskStatus, string> = { running:'运行中', succeeded:'已完成', failed:'失败', cancelled:'已取消', interrupted:'已中断' };

function Combine({ task, artifacts }: { task: TaskRun; artifacts: WorkArtifact[] }) {
  const [ids, setIds] = useState(() => artifacts.filter(a => !a.finishReason || a.finishReason === 'stop').map(a => a.id));
  const [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const capture = useWorkbenchFence(), work = useRef<AbortController>();
  useEffect(() => () => work.current?.abort(), []);
  const selected = ids.map(id => artifacts.find(a => a.id === id)).filter((v): v is WorkArtifact => Boolean(v));
  async function make(save: boolean) {
    if (work.current) return;
    const active = capture(), controller = new AbortController();
    work.current = controller; setBusy(true); setMessage('');
    try {
      const { runPresentation } = await import('@/officeTasks/runPresentation');
      const deck = await runPresentation(task.id, task.title, selected, controller.signal);
      if (!active()) return;
      if (save) {
        const { splitDeck } = await import('@/officeTasks/pptxSnapshot');
        const { images, slides } = splitDeck(deck);
        if (!active()) return;
        const store = useWorkbenchStore.getState(), id = crypto.randomUUID();
        store.updateProject(id, { id, title:deck.title, kind:'slides', images, updatedAt:new Date().toISOString(),
          content:JSON.stringify({ ...deck, slides, selectedSlide:slides[0].id }) });
        await store.retryStorage();
        if (active()) setMessage('已保存 ' + slides.length + ' 页。请在「文档生成 → PowerPoint → 本机草稿」中打开。');
      } else {
        const { exportDesignedPptx } = await import('@/officeTasks/pptxDesign');
        const bytes = await exportDesignedPptx(deck);
        if (!active()) return;
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([bytes], {type:'application/vnd.openxmlformats-officedocument.presentationml.presentation'}));
        link.download = deck.title.replace(/[<>:"/\\|?*]/g, '_') + '.pptx';
        link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        setMessage('已生成 ' + deck.slides.length + ' 页，已发起下载。');
      }
    } catch (e) { if (active()) setMessage(e instanceof Error ? e.message : '组合演示失败。'); }
    finally { work.current = undefined; if (active()) setBusy(false); }
  }
  return <fieldset className="grid min-w-0 gap-2 border-t border-line pt-3" disabled={busy}>
    <legend className="text-sm font-medium">组合为演示 · 按勾选顺序排页</legend>
    {artifacts.map(a => <label key={a.id} className="flex min-w-0 items-center gap-2 text-sm">
      <input type="checkbox" checked={ids.includes(a.id)} disabled={Boolean(a.finishReason && a.finishReason !== 'stop')}
        onChange={e => setIds(e.target.checked ? [...ids, a.id] : ids.filter(id => id !== a.id))} />
      <span className="truncate">{ids.includes(a.id) ? ids.indexOf(a.id)+1 + ' · ' : ''}{a.name} · v{a.version}{a.finishReason && a.finishReason !== 'stop' ? ' · 输出未完成' : ''}</span>
    </label>)}
    <div className="flex flex-wrap gap-2"><button className="work-command" disabled={!selected.length} onClick={() => void make(true)}>存为演示草稿</button>
      <button className="work-command" disabled={!selected.length} onClick={() => void make(false)}>下载组合 PPTX</button></div>
    <p className="text-xs text-ink-secondary">文字可继续编辑，表格转为分行文字，图表作为图片插入。仅在本机处理。</p>
    {message && <p role="status" className="text-sm">{message}</p>}
  </fieldset>;
}

export function LongTaskRuns({ open }: { open:(task: TaskRun) => void }) {
  const { taskRuns, artifacts, cancelTask } = useWorkbenchStore();
  const [query, setQuery] = useState(''), [filter, setFilter] = useState('');
  const tasks = taskRuns.filter(t => (t.type === 'workflow.run' || t.type === 'office.tools') && (!filter || t.status === filter)
    && t.title.toLowerCase().includes(query.trim().toLowerCase()));
  return <section className="min-h-0 flex-1 space-y-3 overflow-auto p-4" aria-label="长任务运行中心">
    <div className="flex flex-wrap gap-2"><input className="work-input min-w-0 flex-1" aria-label="搜索长任务" placeholder="搜索任务标题" value={query} onChange={e => setQuery(e.target.value)} />
      <select className="work-input" aria-label="运行状态" value={filter} onChange={e => setFilter(e.target.value)}><option value="">全部状态</option>
        {Object.entries(statuses).map(([key,label]) => <option key={key} value={key}>{label}</option>)}</select></div>
    {!tasks.length && <p className="text-sm text-ink-secondary">没有符合条件的长任务。</p>}
    {tasks.map(task => {
      const outputs = task.artifactIds.map(id => artifacts.find(a => a.taskId === task.id && a.id === id)).filter((a): a is WorkArtifact => !!a);
      const latest = outputs.filter(a => !a.parentArtifactId).map(a => artifactSeries(a, outputs)[0]);
      return <article key={task.id} className="space-y-3 rounded border border-line p-4">
        <div className="flex flex-wrap items-center justify-between gap-2"><b className="break-all">{task.title}</b><span className="text-sm">{statuses[task.status]}</span></div>
        <div className="text-xs text-ink-secondary">{task.type === 'workflow.run' ? '流程编排' : '自主多步骤'} · {new Date(task.updatedAt).toLocaleString()} · {task.toolRunIds.length} 条步骤记录 · {latest.length} 份成果</div>
        {task.error && <p className="break-all text-sm text-danger">{task.error}</p>}
        <div className="flex flex-wrap gap-2"><button className="work-command" onClick={() => open(task)}>查看步骤与成果</button>
          {task.status === 'running' && <button className="work-command" onClick={() => cancelTask(task.id)}>停止任务</button>}</div>
        {task.status !== 'running' && latest.length > 0 && <details><summary className="cursor-pointer text-sm">将成果组合为演示</summary>
          <Combine key={latest.map(a => a.id).join(':')} task={task} artifacts={latest} /></details>}
      </article>;
    })}
  </section>;
}
