import { useEffect, useRef, useState } from 'react';
import { OFFICE_LIMITS, prepareOfficeResume } from '@/officeTasks/officeCheckpoint';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import { useAuthStore } from '@/store/authStore';
import type { TaskRun } from '@/types/workbench';

export function OfficeResume({ task }: { task: TaskRun }) {
  const [open, setOpen] = useState(false);
  if (task.type !== 'office.tools' || !['failed', 'interrupted', 'cancelled'].includes(task.status)) return null;
  return <div className="mt-3 min-w-0">
    <button type="button" aria-expanded={open} className="work-command" onClick={() => setOpen(!open)}>{open ? '收起续跑选项' : '从断点续跑'}</button>
    {open && <ResumeOptions key={task.id} task={task} />}
  </div>;
}

function ResumeOptions({ task }: { task: TaskRun }) {
  const { profiles, accountModel, toolRuns, artifacts, resumeOfficeToolTask, storageError } = useWorkbenchStore();
  const user = useAuthStore(state => state.isAuthenticated ? state.user?.id : undefined);
  const [selected, select] = useState(task.profileId), [cloud, setCloud] = useState(false), [search, setSearch] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const submitting = useRef(false);
  const profile = profiles.find(item => item.id === selected);
  const account = selected === ACCOUNT_MODEL_ID && !!accountModel && accountModel.userId === user;
  const remote = account || profile?.mode === 'relay' || profile?.mode === 'direct';
  useEffect(() => { setCloud(false); setSearch(false); setError(''); }, [task, user, selected, profile, accountModel]);
  let plan;
  try { plan = prepareOfficeResume(task, toolRuns, artifacts); }
  catch (e) { return <p className="mt-2 text-sm text-danger" role="alert">{e instanceof Error ? e.message : '无法读取任务断点。'}</p>; }
  const localFinish = Boolean(plan.summary);
  const remaining = Math.max(0, OFFICE_LIMITS.searches - plan.searches);
  async function submit() {
    if (submitting.current) return;
    submitting.current = true; setBusy(true); setError(''); setCloud(false); setSearch(false);
    try { await resumeOfficeToolTask(task.id, selected, Boolean(remote && cloud), !localFinish && remaining > 0 && search); }
    catch (e) { setError(e instanceof Error ? e.message : '无法续跑，请检查任务记录。'); }
    finally { submitting.current = false; setBusy(false); }
  }
  return <fieldset disabled={busy} className="mt-2 grid min-w-0 gap-3 rounded border border-line bg-muted p-3 text-sm">
    <p>沿用 {plan.outputs.length} 份原始成果 · 已有 {plan.executed} 条工具结果 · {plan.pending.length} 项待处理</p>
    {localFinish ? <p>总结已保存，可直接在本机完成任务。</p> : <>
      <details><summary className="cursor-pointer">查看原任务材料和工具记录</summary>
        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all text-xs">{[task.instruction, task.officeInput?.sourceContent, task.officeInput?.csv,
          ...plan.rounds.flatMap(round => [round.content, ...round.tool_calls.map(call => call.function.name + ' ' + call.function.arguments), ...round.results.map(step => step.result)])].filter(Boolean).join('\n\n')}</pre>
      </details>
      <p className="text-xs text-ink-secondary">保留手动编辑和导出记录，模型只接收原任务材料和执行上下文。本次最多 6 轮，任务累计最多 8 次工具调用。</p>
      {plan.uncertainSearches.size > 0 && <p>上次有搜索结果未确认，续跑将跳过相同搜索词。</p>}
      <label className="work-label">续跑模型<select className="work-input" value={account || profile ? selected : ''} onChange={e => select(e.target.value)}>
        <option value="" disabled>请重新选择模型</option>
        {profiles.map(item => <option key={item.id} value={item.id}>{item.name} · {item.model}</option>)}
        {accountModel && accountModel.userId === user && <option value={ACCOUNT_MODEL_ID}>账号云端 · {accountModel.model}</option>}
      </select></label>
      {remote && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={cloud} onChange={e => setCloud(e.target.checked)} />允许本次续跑发送原任务材料、工具参数、结果和生成内容给所选云端模型，可能计费。</label>}
      {remaining > 0 && plan.executed < OFFICE_LIMITS.tools && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={search} onChange={e => setSearch(e.target.checked)} />允许本次续跑将搜索词发送给中文维基百科并将摘要交给模型（最多再搜索 {remaining} 次）。</label>}
    </>}
    {(storageError || error) && <p role="alert" className="text-danger">{storageError ? '请先重试本机保存。' : error}</p>}
    <button type="button" className="work-command justify-self-start bg-brand text-white" disabled={busy || !!storageError || (!localFinish && (!account && !profile || remote && !cloud))} onClick={() => void submit()}>
      {localFinish ? '恢复已保存的总结' : '继续原任务'}
    </button>
  </fieldset>;
}
