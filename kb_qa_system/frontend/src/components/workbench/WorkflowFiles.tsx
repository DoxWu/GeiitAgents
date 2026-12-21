import { useEffect, useRef, useState } from 'react';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { TaskRun, ToolRun } from '@/types/workbench';
import { downloadRunFile, saveRunSlides } from './runFileActions';

function WorkflowFile({ task, step }: { task: TaskRun; step: ToolRun }) {
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('');
  const capture = useWorkbenchFence(), job = useRef<AbortController>();
  useEffect(() => () => job.current?.abort(), []);
  const node = task.workflow?.definition.nodes.find(n => n.id === step.workflowNodeId);
  if (!node) return null;
  const deck = node.kind === 'build_presentation';
  async function open() {
    if (job.current) return;
    const active = capture(), controller = new AbortController();
    job.current = controller; setBusy(true); setNotice('');
    try {
      const { reopenFilePort } = await import('@/workflows/filePort');
      const state = useWorkbenchStore.getState();
      if (!active() || !state.taskRuns.some(t => t.id === task.id)) return;
      const output = await reopenFilePort(task, step.id, state.toolRuns, state.artifacts, controller.signal);
      if (!active()) return;
      if (output.deck) {
        const saved = await saveRunSlides(output.deck, active);
        if (active() && saved) setNotice(saved);
      } else if (output.file) {
        const { name, bytes, mime } = output.file;
        downloadRunFile(name, bytes, mime);
        setNotice('已发起下载：' + name);
      }
    } catch (error) { if (active()) setNotice(error instanceof Error ? error.message : '重建文件失败，请核对上游成果。'); }
    finally { job.current = undefined; if (active()) setBusy(false); }
  }
  return <div className="flex flex-wrap items-center gap-2 text-sm">
    <span className="min-w-0 break-all">{node.title}</span>
    <button className="work-command" disabled={busy} onClick={() => void open()}>{busy ? '正在生成…' : deck ? '存为演示草稿' : '下载 ' + node.exportFormat?.toUpperCase()}</button>
    {notice && <p role="status" className="w-full break-all text-xs">{notice}</p>}
  </div>;
}
export function WorkflowFiles({ task, steps }: { task: TaskRun; steps: ToolRun[] }) {
  const files = task.toolRunIds.map(id => steps.find(s => s.id === id && s.taskId === task.id))
    .filter((s): s is ToolRun => !!s && ['workflow.build_presentation', 'workflow.export_file'].includes(s.tool)
      && s.status === 'succeeded' && !!s.result && s.result.startsWith('{'));
  if (!files.length) return null;
  return <section className="grid gap-2 rounded border border-line p-3" aria-label="工作流交付">
    <strong className="text-sm">演示与文件</strong>
    {files.map(step => <WorkflowFile key={step.id} task={task} step={step} />)}
    <p className="text-xs text-ink-secondary">按本次运行的已保存成果在本机重建，不再调用模型或工具。</p>
  </section>;
}
