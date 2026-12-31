import { useWorkbookPicker } from './useWorkbookPicker';
import { ModelProgress } from './ModelProgress';
import { OfficeResume } from './OfficeResume';
import { TaskNavigation } from './TaskNavigation';
import { Hint } from './Hint';
import { useTaskNavigation } from '@/hooks/useTaskNavigation';
import { useEffect, useRef, useState } from 'react';
import { AgentSequence } from './AgentSequence';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import { useAuthStore } from '@/store/authStore';
import type { OfficeToolInput } from '@/officeTasks/toolRunner';
import type { TaskStatus, WorkArtifact } from '@/types/workbench';
import { ToolArtifact } from './ToolArtifact';
import { artifactSeries } from '@/officeTasks/artifactSeries';
import { useTaskReference } from './useTaskReference';

const statusText: Record<TaskStatus, string> = { running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const toolText: Record<string, string> = { 'model.tools': '请求模型', 'office.inspect_csv': '读取 CSV', 'office.render_chart': '生成图表', 'office.create_document': '创建文档', 'office.search_wikipedia': '搜索维基百科', 'document.export-docx': '导出 Word' };

export function OfficeToolTasks({ focus, active = true }: { focus?: { id: string }; active?: boolean } = {}) {
  const store = useWorkbenchStore(), userId = useAuthStore(s => s.isAuthenticated ? s.user?.id : undefined);
  const [input, setInput] = useState<OfficeToolInput>({ title: '', instruction: '', sourceContent: '', csv: '' });
  const [profileId, setProfileId] = useState(''), [allowCloud, setAllowCloud] = useState(false), [busy, setBusy] = useState(false);
  const [allowWebSearch, setAllowWebSearch] = useState(false);
  const [selected, setSelected] = useState(''), [selectedArtifact, setSelectedArtifact] = useState(''), [error, setError] = useState('');
  const workbook = useWorkbookPicker(active);
  const [sheetNotice, setSheetNotice] = useState('');
  const [importedSheet, setImportedSheet] = useState('');
  const [readingTable, setReadingTable] = useState(false);
  const mounted = useRef(false), starting = useRef(false), readVersion = useRef(0);
  useEffect(() => { const reads = readVersion; mounted.current = true; return () => { mounted.current = false; reads.current++; }; }, []);
  const chosen = profileId || store.profiles[0]?.id || (store.accountModel ? ACCOUNT_MODEL_ID : '');
  const chosenProfile = store.profiles.find(profile => profile.id === chosen);
  const cloud = chosen === ACCOUNT_MODEL_ID || ['relay', 'direct'].includes(chosenProfile?.mode || '');
  useEffect(() => { setAllowCloud(false); setAllowWebSearch(false); }, [active, chosen, chosenProfile, userId, store.accountModel]);
  useEffect(() => {
    if (!focus || !useWorkbenchStore.getState().taskRuns.some(t => t.type === 'office.tools' && t.id === focus.id)) return;
    setSelected(focus.id); setSelectedArtifact('');
  }, [focus]);
  const tasks = store.taskRuns.filter(task => task.type === 'office.tools');
  const task = tasks.find(task => task.id === selected) || tasks[0];
  const taskNavigation = useTaskNavigation(task?.id);
  const artifacts = task ? task.artifactIds.map(id => store.artifacts.find(item => item.id === id)).filter((item): item is WorkArtifact => Boolean(item)) : [];
  const roots = artifacts.filter(item => !item.parentArtifactId);
  const root = roots.find(item => item.id === selectedArtifact) || roots[0];
  const versions = root?.kind === 'markdown' ? artifactSeries(root, artifacts) : undefined;
  const artifact = versions?.[0] || root;
  function invalidate() { setAllowCloud(false); setAllowWebSearch(false); }
  function change(patch: Partial<OfficeToolInput>) {
    setInput(current => ({ ...current, ...patch }));
    if (patch.csv !== undefined) {
      readVersion.current++; setReadingTable(false); setImportedSheet(''); setSheetNotice('');
    }
    invalidate(); setError('');
  }
  const reference = useTaskReference({
    max: 50000, name: input.sourceName, content: input.sourceContent, active: active && store.unlocked, disabled: busy,
    invalidate, report: setError, apply: (sourceName, sourceContent) => change({ sourceContent, sourceName }),
  });
  const pending = readingTable || reference.blocked;
  useEffect(() => {
    if (!active || !store.unlocked) { readVersion.current++; setReadingTable(false); }
  }, [active, store.unlocked]);
  async function openTable(file?: File) {
    if (!file) return;
    const version = ++readVersion.current, current = workbook.capture();
    setReadingTable(true); invalidate();
    try {
      const xlsx = /\.xlsx$/i.test(file.name);
      if (!file.size || file.size > (xlsx ? 2000000 : 400000) || !/\.(csv|xlsx)$/i.test(file.name)) throw new Error('请选择 CSV（400 KB 内）或 XLSX（2 MB 内）。');
      let content: string, sheetName = '', detail = '';
      if (xlsx) {
        const parsed = await workbook.pick(file);
        if (!parsed) return;
        content = parsed.csv; sheetName = parsed.sheetName; detail = parsed.notice || '';
      } else {
        workbook.reset();
        content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      }
      if (!current() || version !== readVersion.current) return;
      if (content.length > 100000) throw new Error('表格文本超过 100000 字符限制。');
      change({ csv: content }); setImportedSheet(sheetName); setSheetNotice(detail);
    } catch (error) { if (current() && version === readVersion.current) setError(error instanceof Error ? error.message : '无法读取文件。'); }
    finally { if (mounted.current && version === readVersion.current) setReadingTable(false); }
  }
  async function start() {
    if (starting.current || pending || (cloud && !allowCloud)) return;
    starting.current = true; readVersion.current++; setBusy(true); setError(''); setSelected('');
    const consent = allowCloud, searchConsent = allowWebSearch; setAllowCloud(false); setAllowWebSearch(false);
    try { const id = await store.startOfficeToolTask(chosen, input, consent, searchConsent); if (mounted.current) setSelected(id); }
    catch (error) { if (mounted.current) setError(error instanceof Error ? error.message : '多步骤任务失败。'); }
    finally { starting.current = false; if (mounted.current) setBusy(false); }
  }
  return <section aria-label="多步骤办公任务" className="grid min-h-0 min-w-0 flex-1 grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)]">
    <aside className="max-h-32 overflow-auto border-b border-line p-3 md:max-h-none md:border-b-0 md:border-r">
      <h2 className="mb-3 text-sm font-medium">多步骤任务记录</h2>
      {tasks.map(item => <button key={item.id} className={`mb-1 block w-full rounded p-2 text-left ${item.id === task?.id ? 'bg-muted' : ''}`} onClick={() => { setSelected(item.id); setSelectedArtifact(''); taskNavigation.showResult(); }}><span className="block truncate">{item.title}</span><span className="text-xs text-ink-secondary">{statusText[item.status]} · {item.artifactIds.length} 个成果</span></button>)}
    </aside>
    <div className="min-h-0 min-w-0 overflow-auto p-4 sm:p-6"><div className="mx-auto max-w-4xl">
      <h1 className="text-xl font-semibold">多步骤办公助手</h1>
      <AgentSequence />
      <div><Hint label="多步骤办公助手">让模型按目标读取本次 CSV/XLSX 表格、生成图表和 Markdown 文档。文档可分别编辑、比较和恢复版本，所有成果保存到本机加密库。需要模型支持工具调用；单次运行最多 6 轮请求，任务累计最多 8 次工具调用。可停止后从断点续跑。</Hint></div>
      <TaskNavigation hasTask={Boolean(task)} onResult={taskNavigation.showResult} onInput={taskNavigation.showInput} />
      {error && <p role="alert" className="mt-4 text-sm text-danger">{error}</p>}
      <div ref={taskNavigation.resultRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20">
      {task && <section aria-label="多步骤任务详情" className="mt-6 flex min-w-0 flex-col border-t border-line pt-4">
        <h2 className="break-words text-lg font-medium">{task.title} · {statusText[task.status]}</h2>
        {task.status === 'running' && <ModelProgress owner={'task:' + task.id} />}
        <div className="my-3 flex flex-wrap gap-2">{task.status === 'running' ? <button className="work-command" onClick={() => store.cancelTask(task.id)}>停止此任务</button> : <>
          <button className="work-command" disabled={busy || !task.officeInput} onClick={() => { if (task.officeInput) { workbook.reset(); reference.reset(); change({ sourceName: undefined, sourceContent: '', csv: '', ...task.officeInput }); setImportedSheet(''); setProfileId(task.profileId); taskNavigation.showInput(); } }}>复用输入（新任务）</button>
          <button className="work-command" onClick={() => { if (window.confirm('删除此任务、执行记录和全部成果？')) void store.removeTask(task.id).catch(e => setError(e instanceof Error ? e.message : '删除失败。')); }}>删除此任务</button>
        </>}</div>
        {task.error && <p className="text-sm text-danger">{task.error}</p>}
        {active && <OfficeResume key={task.id + task.status} task={task} />}
        <p className="mt-3 text-xs text-ink-secondary">已保存 {roots.length} 个成果{artifacts.length > roots.length ? `，共 ${artifacts.length} 个版本` : ''}；失败或中断任务中的成果需自行核对。文档修改不会更改已完成工具的原始结果。</p>
        <div className={task.status === 'running' ? 'order-1 mt-3' : 'order-2 mt-5'}><h3 className="font-medium">执行过程</h3><ol className="mt-3 grid gap-2">{task.toolRunIds.map(id => store.toolRuns.find(tool => tool.id === id)).filter(Boolean).map(tool => <li key={tool!.id} className="rounded border border-line p-2 text-sm"><details><summary>{toolText[tool!.tool] || tool!.tool} · {statusText[tool!.status]}{tool!.officeReusedFrom ? ' · 复用历史结果' : ''}{tool!.officeCalls?.length ? ' · ' + tool!.officeCalls.length + ' 个工具调用' : ''}</summary>
          {tool!.arguments && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{tool!.arguments}</pre>}{tool!.result && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{tool!.result}</pre>}{tool!.error && <p>{tool!.error}</p>}</details></li>)}</ol></div>
        {store.storageError && <button className="work-command mt-3" onClick={() => void store.retryStorage().catch(e => setError(e instanceof Error ? e.message : '保存失败。'))}>重试本机保存</button>}
        <div className={task.status === 'running' ? 'order-2' : 'order-1'}>
        {!!roots.length && <label className="work-label mt-4">选择成果<select className="work-input" value={root?.id || ''} onChange={e => setSelectedArtifact(e.target.value)}>{roots.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
        {artifact && <ToolArtifact key={root!.id} artifact={artifact} versions={versions} running={task.status === 'running'} />}
        {task.summary && <details className="mt-3 text-sm"><summary>任务总结</summary><p className="mt-2 whitespace-pre-wrap break-words">{task.summary}</p></details>}
        </div>
      </section>}
      </div>
      <div ref={taskNavigation.inputRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20">
      <form className="mt-5 grid gap-3" onSubmit={event => { event.preventDefault(); void start(); }}>
        <fieldset disabled={busy} className="grid min-w-0 gap-3">
          <label className="work-label">任务标题<input className="work-input" required maxLength={100} value={input.title} onChange={e => change({ title: e.target.value })} /></label>
          <label className="work-label">办公目标<textarea className="work-input min-h-24" required maxLength={10000} placeholder="例如：检查销售 CSV，绘制趋势图，并生成带结论与待确认事项的汇报文档。" value={input.instruction} onChange={e => change({ instruction: e.target.value })} /></label>
          <label className="work-label">任务模型<select className="work-input" value={chosen} onChange={e => { setProfileId(e.target.value); setAllowCloud(false); }}><option value="" disabled>请选择模型</option>{store.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {profile.model}</option>)}{store.accountModel && <option value={ACCOUNT_MODEL_ID}>账号云端 · {store.accountModel.model}</option>}</select></label>
          <label className="work-label">参考材料（可选）<textarea className="work-input min-h-24" maxLength={50000} value={input.sourceContent || ''} onChange={e => { reference.reset(); change({ sourceContent: e.target.value, sourceName: undefined }); }} /></label>
          {reference.controls}
          <label className="work-label">导入参考文件（MD/TXT 2 MiB，DOCX 2 MB，PPTX 5 MB，PDF 10 MB）<input type="file" accept=".md,.markdown,.txt,.docx,.pptx,.pdf" onChange={e => { void reference.open(e.target.files?.[0]); e.target.value = ''; }} /></label>
          <label className="work-label">任务 CSV（可选）<textarea aria-label="任务 CSV（可选）" className="work-input min-h-24 font-mono" maxLength={100000} value={input.csv || ''} onChange={e => change({ csv: e.target.value })} /></label>
          <label className="work-label">导入任务 CSV / XLSX（CSV 400 KB，XLSX 2 MB）<input type="file" accept=".csv,.xlsx" onChange={e => { void openTable(e.target.files?.[0]); e.target.value = ''; }} /></label>{workbook.controls(openTable, busy || pending)}{sheetNotice && <span className="text-xs text-ink-secondary">{sheetNotice}</span>}{importedSheet && <p role="status" className="text-xs text-ink-secondary">工作表：{importedSheet}</p>}
          <p className="text-xs text-ink-secondary">DOCX 提取正文文字、标题、列表和表格；PPTX 最多 120 页，按页提取文本和基本表格；PDF 最多 1000 页，仅提取可选中文本。三者不保留版式或识别图片；PPTX 图表数据及演讲者备注不导入，PDF 扫描页不做 OCR，遗漏内容会提示。表格最多 2,000 条、12 列和 10 万字符。XLSX 可选表和范围，公式只读缓存或留空。单图最多 50 条、1–6 个同量纲数值系列。参考材料最多 50000 字符。运行期间关闭客户端或锁库会中断任务，已保存成果保留，不自动重放。</p>
          {cloud && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" disabled={pending} checked={allowCloud} onChange={e => setAllowCloud(e.target.checked)} />允许本次最多 6 轮请求将目标、参考材料、CSV 工具结果和生成内容发给所选云端模型；可能计费。</label>}
          <label className="flex items-start gap-2 text-sm"><input aria-label="允许本次网络搜索" type="checkbox" className="mt-1" disabled={pending} checked={allowWebSearch} onChange={e => setAllowWebSearch(e.target.checked)} />允许本次将模型生成的搜索词发送给中文维基百科（最多 3 次），并将公开摘要和来源链接交给所选模型。搜索词可能包含任务材料，请核对材料适合公开查询。</label>
          <button className="work-command justify-self-start bg-brand text-white" type="submit" disabled={!chosen || busy || pending || Boolean(cloud && !allowCloud)}>{busy ? '任务运行中…' : '开始多步骤任务'}</button>
        </fieldset>
      </form>
      </div>
    </div></div>
  </section>;
}
