import { transformChart, defaultTransform, type Transform } from '@/officeTasks/chartTransform';
import { useProject } from './ProjectPicker';
import { Hint } from './Hint';
import { TaskNavigation } from './TaskNavigation';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { useTaskNavigation } from '@/hooks/useTaskNavigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, Download, Eye, FileUp, Play, RotateCcw, Trash2 } from 'lucide-react';
import { checkChart, parseChartCsv, renderChartSvg, MAX_CHART_SERIES, type ChartInput } from '@/officeTasks/chart';
import { chartSvgToPng } from '@/officeTasks/chartImage';
import { exportChartXlsx, parseFirstXlsxSheet, XLSX_MIME } from '@/officeTasks/xlsx';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import { connectionMode } from './useVisionChoice';
import type { TaskStatus } from '@/types/workbench';
import { ChartProofPanel } from './ChartProof';
import { beginProof, restoreProof, type ChartProof } from '@/officeTasks/chartProof';
import { ChartImageImport } from './ChartImageImport';

const sample: ChartInput = { title: '季度销售额', csv: '月份,销售额\n一月,120\n二月,180\n三月,150', categoryColumn: 0, valueColumn: 1, chartType: 'bar', unit: '元' };
const status: Record<TaskStatus, string> = { running: '运行中', succeeded: '已完成', failed: '失败', interrupted: '已中断', cancelled: '已取消' };
function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ChartImage({ svg, title }: { svg: string; title: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => { const next = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' })); setUrl(next); return () => URL.revokeObjectURL(next); }, [svg]);
  return <div className="mt-4 max-w-full overflow-x-auto rounded border border-line bg-white p-2">{url && <img src={url} alt={title} className="max-w-none" />}</div>;
}

export function ChartTasks() {
  const store = useWorkbenchStore();
  const [original, setOriginal] = useState<ChartInput>();
  const [rule, setRule] = useState<Transform>(defaultTransform);
  const [input, setInput] = useState<ChartInput>({ ...sample });
  const [checked, setChecked] = useState<ReturnType<typeof checkChart> | null>(null);
  const [selected, setSelected] = useState('');
  const [proof, setProof] = useState<ChartProof>();
  const [imageSession, setImageSession] = useState(0);
  const pendingProof = !!proof && !proof.accepted;
  const [imageParsing, setImageParsing] = useState(false);
  const [workbook, setWorkbook] = useState<{ data: ArrayBuffer; names: string[] }>();
  const [sheet, setSheet] = useState(''), [range, setRange] = useState(''), [cached, setCached] = useState(false);
  const [importedSheet, setImportedSheet] = useState('');
  const [busy, setBusy] = useState(false), [reviewing, setReviewing] = useState(false), [reviewProfileId, setReviewProfileId] = useState(''), [allowCloudReview, setAllowCloudReview] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const requestId = useRef(crypto.randomUUID()), mounted = useRef(false), fileGeneration = useRef(0), fileInput = useRef<HTMLInputElement>(null);
  const reviewController = useRef<AbortController | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; reviewController.current?.abort(); }; }, []);
  const account = store.accountModel ?? store.standaloneVision;
  useEffect(() => {
    if (!reviewProfileId) setReviewProfileId(store.profiles[0]?.id ?? (account?.visionModel ? ACCOUNT_MODEL_ID : ''));
  }, [store.profiles, reviewProfileId, account]);
  const tasks = store.taskRuns.filter(task => task.type === 'chart.generate');
  const task = tasks.find(item => item.id === selected) ?? tasks[0];
  const taskNavigation = useTaskNavigation(task?.id);
  const artifact = store.artifacts.find(item => item.taskId === task?.id && item.kind === 'svg');
  const reviewProfile = reviewProfileId === ACCOUNT_MODEL_ID && account?.visionModel
    ? { id: ACCOUNT_MODEL_ID, mode: 'relay' } : store.profiles.find(profile => profile.id === reviewProfileId);
  useEffect(() => {
    setAllowCloudReview(false);
    reviewController.current?.abort();
  }, [store.unlocked, account, store.profiles, reviewProfileId, artifact?.id]);
  const columns = useMemo(() => { try { return parseChartCsv(input.csv, true).headers; } catch { return []; } }, [input.csv]);
  const selectedValueColumns = input.valueColumns ?? [input.valueColumn];
  const savedData = useMemo(() => { try { return task?.chartInput ? checkChart(task.chartInput) : null; } catch { return null; } }, [task?.chartInput]);
  function change(patch: Partial<ChartInput>, preserveSource = false) {
    if (!preserveSource && patch.csv !== undefined) { setOriginal(undefined); setRule(defaultTransform); setProof(undefined); }
    fileGeneration.current++; setInput(current => ({ ...current, ...patch })); setImportedSheet(''); setChecked(null); setError(''); setNotice(''); requestId.current = crypto.randomUUID();
  }
  const project = useProject('chart', input.title, { ...input, original, rule, proof }, undefined, ({ original, rule, proof, ...draft }) => {
    if (typeof draft.csv !== 'string' || typeof draft.title !== 'string' || draft.csv.length > 100000) throw new Error();
    const restored = proof ? restoreProof(proof) : undefined;
    setImageSession(n => n + 1); change(draft); setProof(restored); setInput(draft); setOriginal(original); setRule(rule ?? defaultTransform); setAllowCloudReview(false);
  }, () => { setImageSession(n => n + 1); change(sample); setInput({ ...sample }); setAllowCloudReview(false); });
  async function reviewChart() {
    if (!task || !artifact || !reviewProfile || reviewing) return;
    const controller = new AbortController(); reviewController.current = controller;
    setReviewing(true); setError(''); setNotice(''); setAllowCloudReview(false);
    try {
      const image = await chartSvgToPng(artifact.content, artifact.name, controller.signal);
      if (controller.signal.aborted) return;
      await useWorkbenchStore.getState().reviewChartImage(task.id, artifact.id, reviewProfile.id, image, reviewProfile.mode !== 'local' && allowCloudReview, controller.signal);
      if (mounted.current && !controller.signal.aborted) setNotice('图表视觉审阅已加密保存。请以本地数值表为准复核数据。');
    } catch (e) {
      if (mounted.current && !controller.signal.aborted) setError(e instanceof Error ? e.message : '图表视觉审阅失败。');
    } finally {
      if (reviewController.current === controller) reviewController.current = null;
      if (mounted.current) setReviewing(false);
    }
  }
  function inspect() { setError(''); setNotice(''); try { setChecked(checkChart(input)); } catch (e) { setChecked(null); setError(e instanceof Error ? e.message : '图表数据检查失败。'); } }
  async function applySheet() {
    if (!workbook) return;
    const epoch = ++fileGeneration.current;
    try {
      const parsed = await parseFirstXlsxSheet(workbook.data, { sheetName: sheet, range, cached });
      if (!mounted.current || epoch !== fileGeneration.current) return;
      change({ csv: parsed.csv, categoryColumn: 0, valueColumn: 1, valueColumns: undefined });
      setImportedSheet(parsed.sheetName);
      if (cached) setNotice('公式只读取上次保存的缓存值，可能已过期，请复核。');
    } catch (e) { if (epoch === fileGeneration.current) setError(e instanceof Error ? e.message : '选区无效。'); }
  }
  async function open(file?: File) {
    if (!file) return;
    const epoch = ++fileGeneration.current;
    try {
      setWorkbook(undefined); setSheet(''); setRange(''); setCached(false);
      if (!file.size) throw new Error('请选择非空 CSV 或 XLSX 文件。');
      let csv: string, sheetName = '';
      if (/\.csv$/i.test(file.name)) {
        if (file.size > 400000) throw new Error('CSV 文件不能超过 400 KB。');
        csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      } else if (/\.xlsx$/i.test(file.name)) {
        if (file.size > 2_000_000) throw new Error('XLSX 文件不能超过 2 MB。');
        const data = await file.arrayBuffer();
        const parsed = await parseFirstXlsxSheet(data, { onSheets: names => {
          if (mounted.current && epoch === fileGeneration.current) { setWorkbook({ data, names }); setSheet(names[0] ?? ''); }
        } });
        csv = parsed.csv; sheetName = parsed.sheetName;
      } else throw new Error('仅支持 UTF-8 CSV 或 XLSX 文件。');
      if (!mounted.current || epoch !== fileGeneration.current) return;
      parseChartCsv(csv, true); change({ csv, categoryColumn: 0, valueColumn: 1, valueColumns: undefined }); setImportedSheet(sheetName);
    } catch (e) { if (mounted.current && epoch === fileGeneration.current) setError(e instanceof Error ? e.message : '无法读取 CSV 或 XLSX 文件。'); }
  }
  async function create() {
    if (!checked) return;
    fileGeneration.current++; setBusy(true); setError(''); setNotice('');
    const id = requestId.current; setSelected(`chart:${id}`);
    try {
      const taskId = await store.startChartTask(input, id);
      if (mounted.current) { setSelected(taskId); setChecked(null); setNotice('图表和检查记录已保存到本机加密库。'); }
    } catch (e) {
      if (mounted.current) {
        const failed = useWorkbenchStore.getState().taskRuns.find(item => item.id === `chart:${id}`);
        if (failed) setSelected(failed.id);
        if (!failed?.artifactIds.length) requestId.current = crypto.randomUUID();
        setError(e instanceof Error ? e.message : '图表生成失败。');
      }
    } finally { if (mounted.current) setBusy(false); }
  }
  return <section className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[240px_minmax(0,1fr)]" aria-label="图表工具">
    <aside className="max-h-32 overflow-auto border-b border-line p-3 md:max-h-none md:border-b-0 md:border-r">
      <h2 className="mb-3 text-sm font-semibold">图表任务</h2>
      {!tasks.length && <p className="text-sm text-ink-secondary">尚无图表记录</p>}
      {tasks.map(item => <button key={item.id} className={`mb-1 block w-full rounded p-2 text-left ${item.id === task?.id ? 'bg-muted' : 'hover:bg-muted'}`} onClick={() => { reviewController.current?.abort(); setSelected(item.id); setAllowCloudReview(false); setNotice(''); taskNavigation.showResult(); }}><span className="block truncate text-sm">{item.title}</span><span className="text-xs text-ink-secondary">{status[item.status]}</span></button>)}
    </aside>
    <div className="min-h-0 min-w-0 overflow-auto p-4 sm:p-6"><div className="mx-auto max-w-5xl">
      <h1 className="text-xl font-semibold">检查与生成图表</h1>
      <div><Hint label="图表生成与审阅">CSV 检查和图表生成在本机完成，不核验业务真实性。可另行请求模型审阅已生成图表的视觉布局；该审阅不能代替下方本地数值检查。</Hint></div>
      <TaskNavigation hasTask={Boolean(task)} onResult={taskNavigation.showResult} onInput={taskNavigation.showInput} />
      {error && <p role="alert" className="mt-4 text-sm text-danger">{error}</p>}{notice && <p role="status" className="mt-4 text-sm">{notice}</p>}
      <div ref={taskNavigation.resultRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20">
      {task && <section aria-label="图表任务详情" className="mt-6 border-t border-line pt-5">
        <div className="flex flex-wrap items-center gap-2"><h2 className="min-w-0 flex-1 break-words text-lg font-semibold">{task.title}</h2>
          <button className="work-command" disabled={busy || pendingProof || imageParsing || !task.chartInput} onClick={() => { if (task.chartInput) { change({ ...task.chartInput, valueColumns: task.chartInput.valueColumns?.slice() }); taskNavigation.showInput(); } }}><RotateCcw size={15} />复用图表输入</button>
          <button className="work-command" disabled={busy || task.status === 'running'} onClick={() => { if (window.confirm('删除此图表任务、输入和成果？')) void store.removeTask(task.id).catch(e => setError(e instanceof Error ? e.message : '删除失败。')); }}><Trash2 size={15} />删除图表任务</button></div>
        <p className="mt-2 text-sm">{status[task.status]} · {new Date(task.updatedAt).toLocaleString()}</p>{task.error && <p className="text-sm text-danger">{task.error}</p>}
        <details className="mt-3 text-xs"><summary>图表执行记录</summary>{store.toolRuns.filter(tool => tool.taskId === task.id).map(tool => <p className="mt-1" key={tool.id}>{tool.tool} · {status[tool.status]}{tool.converterVersion ? ` · ${tool.converterVersion}` : ''}</p>)}</details>
        {store.storageError && <button className="work-command mt-3" onClick={() => void store.retryStorage().catch(e => setError(e instanceof Error ? e.message : '保存失败。'))}>重试本机保存</button>}
        {artifact && <ChartDownloads key={artifact.id} svg={artifact.content} name={artifact.name} title={task.title} sha256={artifact.sha256} chartInput={task.chartInput} />}
        {artifact && task.status === 'succeeded' && <section aria-label="图表视觉审阅" className="mt-5 border-t border-line pt-4">
          <h3 className="font-medium">图表视觉审阅</h3>
          {!account?.visionModel && !store.profiles.length ? <p className="mt-2 text-sm text-ink-secondary">请先在模型连接中添加一个兼容的视觉模型。</p> : <div className="mt-3 grid gap-3 sm:max-w-2xl">
            <label className="work-label">审阅模型<select aria-label="图表审阅模型" className="work-input" disabled={reviewing} value={reviewProfileId} onChange={event => { setReviewProfileId(event.target.value); setAllowCloudReview(false); }}>
              {reviewProfileId && !reviewProfile && <option value={reviewProfileId} disabled>此连接不可用，请重新选择</option>}
              {account?.visionModel && <option value={ACCOUNT_MODEL_ID}>账号视觉模型 · {account.visionModel}</option>}
              {store.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {connectionMode(profile.mode)} · {profile.capabilities?.vision?.state === 'supported' ? '图片已验证' : profile.capabilities?.vision?.state === 'unsupported' ? '图片测试未通过' : '图片能力未验证'}</option>)}
            </select></label>
            {['relay', 'direct'].includes(reviewProfile?.mode || '') && <label className="flex items-start gap-2 text-sm leading-6"><input className="mt-1" type="checkbox" disabled={reviewing} checked={allowCloudReview} onChange={event => setAllowCloudReview(event.target.checked)} />我允许本次将此图表图片发送给所选云端模型审阅</label>}
            <p className="text-xs text-ink-secondary">只发送当前 SVG 成果转换的 PNG 图片，不发送原始 CSV。模型可能计费；审阅意见不能验证图表中的精确数值。</p>
            <div className="flex flex-wrap gap-2"><button className="work-command" disabled={reviewing || !reviewProfile || reviewProfile.mode !== 'local' && !allowCloudReview} onClick={() => void reviewChart()}><Eye size={16} />{reviewing ? '正在审阅…' : '请求视觉审阅'}</button>
              {reviewing && <button className="work-command" onClick={() => { reviewController.current?.abort(); }}>取消审阅</button>}</div>
          </div>}
          {task.chartReview && task.chartReview.artifactSha256 === artifact.sha256 && <div className="mt-4 border-l-2 border-brand pl-3" aria-label="已保存的图表审阅">
            <p className="text-xs text-ink-secondary">{task.chartReview.model} · {new Date(task.chartReview.reviewedAt).toLocaleString()}</p>
            <p className="mt-2 whitespace-pre-wrap break-words text-sm">{task.chartReview.answer}</p>
          </div>}
        </section>}
        {savedData && <ChartChecks data={savedData} />}
      </section>}
      </div>
      <div ref={taskNavigation.inputRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20">
      {project.picker}
      <ChartImageImport key={imageSession} disabled={busy || pendingProof} contextKey={`${task?.id ?? ''}:${requestId.current}`} onBusyChange={setImageParsing} onDraft={draft => {
        fileGeneration.current++; setProof(beginProof(draft)); setError(''); setNotice('');
      }} />
      {proof && <ChartProofPanel proof={proof} disabled={busy || imageParsing} current={input.csv !== sample.csv ? input : undefined}
        update={setProof} apply={next => {
          change(next); setInput(next); setProof({ ...proof, accepted: true }); setChecked(checkChart(next));
          setWorkbook(undefined); setNotice('已载入校对数据。请核对预览后保存图表。');
        }} />}
      <fieldset disabled={busy || imageParsing || pendingProof} className="mt-5 grid min-w-0 gap-4 border-b border-line pb-5 sm:grid-cols-2">
        <label className="work-label">图表标题<input className="work-input" maxLength={80} value={input.title} onChange={e => change({ title: e.target.value })} /></label>
        <label className="work-label">单位（可选）<input className="work-input" maxLength={20} value={input.unit} onChange={e => change({ unit: e.target.value })} /></label>
        <label className="work-label sm:col-span-2">CSV 数据<textarea aria-label="CSV 数据" className="work-input min-h-40 resize-y font-mono" maxLength={100000} value={input.csv} onChange={e => change({ csv: e.target.value }, true)} /></label>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2"><button className="work-command" onClick={() => fileInput.current?.click()}><FileUp size={16} />导入 CSV / XLSX</button><button className="work-command" onClick={() => change({ ...sample, valueColumns: undefined })}>使用示例数据</button>
          <input ref={fileInput} hidden type="file" accept=".csv,.xlsx" aria-label="选择图表 CSV 或 XLSX 文件" onChange={e => { void open(e.target.files?.[0]); e.target.value = ''; }} />{importedSheet && <span role="status" className="text-sm text-ink-secondary">工作表：{importedSheet}</span>}</div>
        <details className="sm:col-span-2 text-sm"><summary className="cursor-pointer">筛选、汇总与换算（原表 2000 行，绘图 50 行） · {original ? '已保留原始数据' : '按下方所选列处理'}</summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-3">
            <label className="work-label">分类包含<input className="work-input" maxLength={60} value={rule.match} onChange={e => setRule({ ...rule, match: e.target.value })} /></label>
            <label className="work-label">同名分类<select className="work-input" value={rule.aggregate} onChange={e => setRule({ ...rule, aggregate: e.target.value as Transform['aggregate'] })}><option value="none">保留每行</option><option value="sum">合计</option><option value="mean">平均</option><option value="month">日期按月合计</option></select></label>
            <label className="work-label">数值除以<input className="work-input" type="number" step="any" value={rule.divisor} onChange={e => setRule({ ...rule, divisor: Number(e.target.value) })} /></label>
            <button className="work-command" type="button" onClick={() => {
              try { const base = original ?? input; const next = transformChart({ ...base, title: input.title, unit: input.unit, chartType: input.chartType }, rule);
                setOriginal(base); change(next, true); setNotice('已处理所选列。请核对数值及单位；再次应用始终使用原始表。');
              } catch (e) { setError(e instanceof Error ? e.message : '无法处理此表。'); }
            }}>从原表应用</button>
            {original && <button className="work-command" type="button" onClick={() => { change(original, true); setOriginal(undefined); setRule(defaultTransform); setInput(original); }}>恢复原表和列选择</button>}
            <button className="work-command" type="button" onClick={() => void store.saveReferenceDocument(input.title + '.csv', input.csv).then(() => setNotice('已保存校对表，可在文档生成中从本机资料库载入。')).catch(e => setError(e.message))}>将校对表存入资料库</button>
          </div>
        </details>
        {workbook && <div className="grid grid-cols-2 items-end gap-2 sm:col-span-2">
          <label className="work-label">工作表<select className="work-input" value={sheet} onChange={e => setSheet(e.target.value)}>{workbook.names.map(name => <option key={name}>{name}</option>)}</select></label>
          <label className="work-label">选区（含表头）<input className="work-input" placeholder="例如 B5:E25" value={range} onChange={e => setRange(e.target.value)} /></label>
          <label className="text-xs"><input type="checkbox" checked={cached} onChange={e => setCached(e.target.checked)} /> 使用公式缓存值（可能过期，不重算）</label>
          <button type="button" className="work-command" onClick={() => void applySheet()}>读取选区</button>
        </div>}
        <label className="work-label">{input.chartType === 'scatter' ? 'X 轴数值列' : '分类列'}<select aria-label={input.chartType === 'scatter' ? 'X 轴数值列' : '分类列'} className="work-input" value={input.categoryColumn} onChange={e => { const categoryColumn = Number(e.target.value); const valueColumns = selectedValueColumns.filter(column => column !== categoryColumn); change({ categoryColumn, valueColumn: valueColumns[0] ?? -1, valueColumns }); }}>{columns.map((header, index) => <option key={index} value={index}>{index + 1}. {header}</option>)}</select></label>
        <fieldset className="min-w-0 rounded border border-line p-3">
          <legend className="px-1 text-sm font-medium">数值列（可多选）</legend>
          <div className="grid gap-2 sm:grid-cols-2">{columns.map((header, index) => <label key={index} className="flex min-w-0 items-start gap-2 break-all text-sm">
            <input type="checkbox" className="mt-1 shrink-0" aria-label={`数值列：${header}`} checked={selectedValueColumns.includes(index)} disabled={busy || imageParsing || index === input.categoryColumn || (input.chartType === 'pie' && !selectedValueColumns.includes(index)) || (!selectedValueColumns.includes(index) && selectedValueColumns.length >= MAX_CHART_SERIES)} onChange={event => { const valueColumns = event.target.checked ? [...selectedValueColumns, index] : selectedValueColumns.filter(column => column !== index); change({ valueColumn: valueColumns[0] ?? -1, valueColumns }); }} />{header}
          </label>)}</div>
          <p className="mt-2 text-xs text-ink-secondary">散点图把这些列作为 Y 轴系列，与 X 轴数值按原始行对应；柱状图、水平条形图和折线图可选择 1–{MAX_CHART_SERIES} 个系列，饼图只支持单个非负系列。</p>
        </fieldset>
        <label className="work-label">图表类型<select aria-label="图表类型" className="work-input" value={input.chartType} onChange={e => { const chartType = e.target.value as ChartInput['chartType']; change({ chartType, ...(chartType === 'pie' ? { valueColumn: selectedValueColumns[0] ?? -1, valueColumns: selectedValueColumns.slice(0, 1) } : {}) }); }}><option value="bar">柱状图</option><option value="horizontal_bar">水平条形图</option><option value="line">折线图</option><option value="pie">饼图</option><option value="scatter">散点图</option></select></label>
        <div className="flex flex-wrap items-end gap-2"><button className="work-command" onClick={inspect}><BarChart3 size={16} />检查并预览</button><button className="work-command bg-brand text-white" disabled={!checked || busy} onClick={() => void create()}><Play size={16} />{busy ? '保存中…' : '保存图表任务'}</button></div>
      </fieldset>
      {checked && <details open className="mt-5"><summary>未保存预览 · {checked.points.length} 条数据</summary><ChartImage svg={renderChartSvg(checked)} title={`预览：${checked.input.title}`} /><ChartChecks data={checked} /></details>}
      </div>
    </div></div>
  </section>;
}

function ChartChecks({ data }: { data: ReturnType<typeof checkChart> }) {
  return <div className="mt-4 text-sm">
    <p className="font-medium">检查通过 · {data.points.length} 条数据 · {data.series.length} 个系列 · {data.warnings.length} 条提示</p>
    {data.warnings.map(warning => <p key={warning} className="mt-1 text-ink-secondary">{warning}</p>)}
    <details className="mt-3"><summary>查看完整数值</summary><div className="overflow-x-auto"><table className="mt-2 w-full"><caption className="sr-only">图表完整数据</caption><thead><tr><th className="border border-line p-2 text-left">{data.input.chartType === 'scatter' ? data.categoryLabel : '分类'}</th>{data.valueLabels.map(label => <th className="border border-line p-2 text-left" key={label}>{label}{data.input.unit ? `（${data.input.unit}）` : ''}</th>)}</tr></thead><tbody>{data.points.map((point, index) => <tr key={index}><td className="break-all border border-line p-2">{point.label}</td>{data.series.map(current => <td className="border border-line p-2" key={current.label}>{current.points[index].value}</td>)}</tr>)}</tbody></table></div></details>
  </div>;
}

function ChartDownloads({ svg, name, title, sha256, chartInput }: { svg: string; name: string; title: string; sha256: string; chartInput?: ChartInput }) {
  const [busy, setBusy] = useState(false), [xlsxBusy, setXlsxBusy] = useState(false), [error, setError] = useState('');
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const capture = useWorkbenchFence();
  const [drafting, setDrafting] = useState(false), [draftName, setDraftName] = useState('');
  async function toDocument() {
    if (!chartInput || drafting) return;
    const current = capture(); setDrafting(true); setError(''); setDraftName('');
    try {
      const image = await chartSvgToPng(svg, name, new AbortController().signal);
      if (!current()) return;
      const store = useWorkbenchStore.getState(), id = crypto.randomUUID();
      const draft = { title: chartInput.title + ' · 图表报告', outputFormat: 'docx', sourceName: chartInput.title + '.csv',
        instruction: '根据所附 CSV 生成图表报告，列出明细表、主要趋势和需要核实的问题。仅使用表中数值。'
          + (chartInput.unit ? '单位：' + chartInput.unit + '。' : ''), sourceContent: chartInput.csv, textOnly: true };
      store.updateProject(id, { id, kind: 'document', title: draft.title, updatedAt: new Date().toISOString(), images: [image], content: JSON.stringify(draft) });
      await store.retryStorage();
      if (current()) setDraftName(draft.title);
    } catch (e) { if (current()) setError(e instanceof Error ? e.message : '创建图文草稿失败。'); }
    finally { if (mounted.current) setDrafting(false); }
  }
  async function png() {
    setBusy(true); setError('');
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    try {
      const image = new Image(); image.src = url; await image.decode();
      if (!mounted.current || !useWorkbenchStore.getState().unlocked) return;
      const width = image.naturalWidth, height = image.naturalHeight;
      if (!width || !height || width * height > 2_500_000) throw new Error('PNG 图表尺寸超过上限，请下载 SVG。');
      const canvas = document.createElement('canvas'); canvas.width = width * 2; canvas.height = height * 2;
      const context = canvas.getContext('2d'); if (!context) throw new Error('当前设备无法创建 PNG 画布。');
      context.scale(2, 2); context.drawImage(image, 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('PNG 编码失败。')), 'image/png'));
      if (mounted.current && useWorkbenchStore.getState().unlocked) download(blob, name.replace(/\.svg$/i, '.png'));
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : 'PNG 导出失败。'); }
    finally { URL.revokeObjectURL(url); if (mounted.current) setBusy(false); }
  }
  async function xlsx() {
    setXlsxBusy(true); setError('');
    try {
      if (!chartInput || !useWorkbenchStore.getState().unlocked) return;
      const bytes = await exportChartXlsx(chartInput);
      if (mounted.current && useWorkbenchStore.getState().unlocked) download(new Blob([bytes.slice().buffer], { type: XLSX_MIME }), name.replace(/\.svg$/i, '.xlsx'));
    } catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : 'XLSX 导出失败。'); }
    finally { if (mounted.current) setXlsxBusy(false); }
  }
  return <div className="mt-4"><p className="text-xs text-ink-secondary">成果 SHA-256 {sha256.slice(0, 12)}… · 下载文件为明文</p>
    <div className="mt-3 flex flex-wrap gap-2"><button className="work-command" onClick={() => download(new Blob([svg], { type: 'image/svg+xml' }), name)}><Download size={16} />下载 SVG</button><button className="work-command" disabled={busy} onClick={() => void png()}><Download size={16} />{busy ? '转换中…' : '下载 PNG'}</button>{chartInput && <button className="work-command" disabled={xlsxBusy} onClick={() => void xlsx()}><Download size={16} />{xlsxBusy ? '生成中…' : '下载 XLSX 数据'}</button>}
      {chartInput && <button className="work-command" disabled={drafting} onClick={() => void toDocument()}>{drafting ? '创建中…' : '转为图文草稿'}</button>}</div>
    {draftName && <p role="status" className="mt-2 text-sm">已在「文档生成 → 未提交草稿」创建「{draftName}」，附原表和本机图表，未发送给模型。</p>}
    {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}<ChartImage svg={svg} title={`成果：${title}`} /></div>;
}
