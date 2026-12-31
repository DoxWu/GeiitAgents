import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, FileUp, Loader2, Trash2 } from 'lucide-react';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { fillTemplate, inspectTemplate, readTemplate, templateMime } from '@/officeTasks/officeTemplate';
import { dateSerial } from '@/officeTasks/excelValues';
import { validNumber, type TemplateDraft, type TemplateField } from '@/officeTasks/templateFields';
import { readWorkImages } from '@/services/workbenchImages';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import type { EditorProject, TemplateFormat, WorkImage } from '@/types/workbench';
import { Hint } from './Hint';
import { downloadRunFile } from './runFileActions';
import { StudioLibrary } from './StudioLibrary';

async function example(format: TemplateFormat, signal: AbortSignal) {
  if (format === 'xlsx') return (await import('@/officeTasks/xlsx')).exportMarkdownTableXlsx(
    '| 项目 | 编号 | 金额 | 交付日期 |\n| --- | --- | --- | --- |\n| {{项目名称}} | {{编号}} | {{数字:金额}} | {{日期:交付日期}} |', '项目台账');
  if (format === 'pptx') return (await (await import('@/officeTasks/pptx')).exportMarkdownPptx(
    '# {{项目名称}}\n\n负责人：{{负责人}}\n\n# 本周进展\n\n{{进展}}\n\n下周：{{下一步}}', '项目周报')).bytes;
  const { exportDocx } = await import('@/officeTasks/docxClient');
  return new Uint8Array((await exportDocx('# {{项目名称}}\n\n负责人：{{负责人}}\n\n## 本周进展\n\n{{进展}}\n\n## 下一步\n\n{{下一步}}', '项目周报', signal)).bytes);
}
interface Props {
  format: TemplateFormat;
  project?: EditorProject;
  select: (project?: EditorProject) => void;
}
export default function OfficeTemplateEditor({ format, project, select }: Props) {
  const store = useWorkbenchStore(), capture = useWorkbenchFence();
  const original = project?.template;
  const draft = useMemo<TemplateDraft>(() => project ? JSON.parse(project.content) : { values: [], pictures: [], instructions: '' }, [project]);
  const values = new Map(draft.values), pictures = new Map(draft.pictures.map((key, i) => [key, project!.images[i]]));
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof inspectTemplate>>>();
  const [busy, setBusy] = useState(''), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [suggestions, setSuggestions] = useState(new Map<string, string>());
  const [profileId, setProfileId] = useState(store.profiles[0]?.id ?? (store.accountModel ? ACCOUNT_MODEL_ID : ''));
  const profile = store.profiles.find(p => p.id === profileId), cloud = profile?.mode !== 'local';
  const [consent, setConsent] = useState(false), [keep, setKeep] = useState(false);
  const [onlyMissing, setOnlyMissing] = useState<Set<string>>(), [page, setPage] = useState('');
  const controller = useRef<AbortController>();
  const fields = plan?.fields ?? [];
  const filled = (field: TemplateField) => field.type === 'image' ? pictures.has(field.name) : !!values.get(field.name)?.trim();
  const missing = fields.filter(field => !filled(field)), pending = missing.filter(f => f.type !== 'image');
  const invalid = fields.filter(f => f.type === 'number' && filled(f) && !validNumber(values.get(f.name)!));
  const invalidDates = fields.filter(f => f.type === 'date' && filled(f) && dateSerial(values.get(f.name)!.trim(), plan?.use1904) === undefined);
  const pages = format === 'pptx' ? [...new Set(fields.flatMap(f => f.places))] : [];
  const visible = (onlyMissing ? fields.filter(f => onlyMissing.has(f.name)) : fields).filter(f => !page || f.places.includes(page));
  const long = fields.filter(f => f.type === 'text' && (values.get(f.name)?.length ?? 0) > (format === 'pptx' ? 80 : 400));
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : '本次操作未成功，请重试。');
  useEffect(() => {
    let live = true;
    if (original) inspectTemplate(original).then(result => { if (live) setPlan(result); }, e => { if (live) fail(e); });
    return () => { live = false; controller.current?.abort(); };
  }, [original]);
  useEffect(() => { setConsent(false); setSuggestions(new Map()); }, [profile, store.accountModel, profileId]);

  async function run(status: string, action: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
    if (controller.current) return;
    const job = new AbortController(), mounted = capture();
    controller.current = job; setBusy(status); setNotice(''); setError('');
    const current = () => mounted() && !job.signal.aborted && controller.current === job;
    try { await action(job.signal, current); }
    catch (e) { if (current()) fail(e); }
    finally { if (controller.current === job) { controller.current = undefined; setBusy(''); } }
  }
  function cancel() { controller.current?.abort(); controller.current = undefined; setBusy(''); setConsent(false); }
  function save(changes: Partial<TemplateDraft>, images = project!.images, title = project!.title) {
    try {
      store.updateProject(project!.id, { ...project!, title, images, updatedAt: new Date().toISOString(), content: JSON.stringify({ ...draft, ...changes }) });
      setError(''); setNotice(''); setConsent(false); setKeep(false);
      if (changes.instructions !== undefined) setSuggestions(new Map());
      return true;
    } catch (e) { fail(e); return false; }
  }
  function attach(name: string, image?: WorkImage) {
    if (image) pictures.set(name, image); else pictures.delete(name);
    save({ pictures: [...pictures.keys()] }, [...pictures.values()]);
  }
  function writeValues(next: Map<string, string>) {
    const updated = new Map(draft.values), remaining = new Map(suggestions);
    for (const [name, value] of next) {
      if (value) updated.set(name, value); else updated.delete(name);
      remaining.delete(name);
    }
    if (save({ values: [...updated] })) setSuggestions(remaining);
  }
  function open(file: File) {
    void run('读取模板', async (_, current) => {
      const template = await readTemplate(file, format);
      await inspectTemplate(template);
      if (!current()) return;
      const item: EditorProject = { id: crypto.randomUUID(), kind: 'template', title: file.name.slice(0,-5).slice(0,120),
        updatedAt: new Date().toISOString(), template, content: JSON.stringify(draft), images: [] };
      store.updateProject(item.id, item); select(item);
    });
  }
  function duplicate() {
    try {
      const copy = { ...project!, id: crypto.randomUUID(), title: (project!.title.slice(0,115) + ' 副本'), updatedAt: new Date().toISOString() };
      store.updateProject(copy.id, copy); select(copy);
    } catch (e) { fail(e); }
  }
  function suggest() {
    setConsent(false); setSuggestions(new Map());
    void run('生成字段建议', async (signal, current) => {
      const result = await store.suggestTemplateFields(profileId, pending, draft.instructions, consent, signal);
      if (current()) setSuggestions(result);
    });
  }
  function download() {
    void run('填充模板', async (signal, current) => {
      const bytes = await fillTemplate(original!, values, pictures, signal);
      if (!current()) return;
      const name = (project!.title.trim() || '文档').replace(/[\\/:*?"<>|]/g, '_') + '-已填.' + format;
      downloadRunFile(name, bytes, templateMime[format]); setNotice('已发起下载：' + name);
    });
  }
  return <section aria-label="模板填充" className="mt-5 grid min-w-0 gap-4 text-sm">
    {busy && <div role="status" className="flex items-center gap-2"><Loader2 className="animate-spin" size={16} />{busy}…<button className="work-command" onClick={cancel}>取消</button></div>}
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!original || !project ? <fieldset disabled={!!busy} className="grid min-w-0 gap-4 rounded-lg border border-line p-5">
      <h2 className="text-base font-semibold">导入自己的 {format.toUpperCase()} 模板</h2>
      <p>在{format === 'xlsx' ? '单元格' : '正文或表格'}中写入 <code className="bg-muted px-1">{'{{项目名称}}'}</code>，同名字段一次填写、同步替换。{format === 'xlsx' && <>数字或日期请占满一个单元格，可用 <code>{'{{数字:金额}}'}</code> 或 <code>{'{{日期:交付日期}}'}</code>。</>}</p>
      <p>要替换已有图片，把图片的替代文字或名称设为 <code className="bg-muted px-1">{'{{图片:封面}}'}</code>，保留原位置和裁剪框。</p>
      <label className="work-label">选择本机模板 · 最大 32 MiB<input type="file" aria-label="选择本机模板" className="work-input w-full" accept={'.' + format} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) open(file); }} /></label>
      <div className="flex flex-wrap items-center gap-2"><button type="button" className="work-command" onClick={() => void run('准备示例', async (signal, current) => {
        const bytes = await example(format, signal);
        if (current()) downloadRunFile('项目示例.' + format, bytes, templateMime[format]);
      })}><Download size={15} />下载示例模板</button><Hint label="模板支持范围">适用于未加密、无宏的 Office 文件。按原文件填充，保留未修改的版面和部件。暂不处理扫描件、母版文字、图表内部标签和公式里的占位符。原件和填写内容随本机加密草稿保存。</Hint></div>
    </fieldset> : <fieldset disabled={!!busy} className="grid min-w-0 gap-4">
      <div className="flex min-w-0 flex-wrap items-end gap-2"><label className="work-label min-w-0 flex-1">模板任务名称<input aria-label="模板任务名称" className="work-input" value={project.title} maxLength={120} onChange={e => save({}, project.images, e.target.value)} /></label>
        <button className="work-command" onClick={duplicate}><Copy size={15} />复制任务</button>
        <button className="work-command" onClick={() => select()}><FileUp size={15} />新模板</button>
        <button className="work-command" onClick={() => { if (window.confirm('删除本机模板任务及填写内容？原始文件不受影响。')) { store.updateProject(project.id); select(); } }}><Trash2 size={15} />删除任务</button></div>
      <p className="truncate text-xs text-ink-secondary">原件：{original.name} · 本机加密草稿</p>
      {!plan && !error && <p>正在识别模板字段…</p>}
      {plan && <>
        <details className="min-w-0 rounded-lg border border-line p-3"><summary className="cursor-pointer font-medium">让模型补填空字段 · {pending.length} 项</summary>
          <div className="mt-3 grid gap-3">
            <label className="work-label">补填模型<select className="work-input" value={profileId} onChange={e => setProfileId(e.target.value)}><option value="">选择模型</option>
              {store.profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
              {store.accountModel && <option value={ACCOUNT_MODEL_ID}>账号云端模型 · {store.accountModel.model}</option>}
            </select></label>
            <label className="work-label">填充要求与参考资料<textarea aria-label="填充要求与参考资料" className="work-input min-h-24" maxLength={50000} value={draft.instructions} onChange={e => save({ instructions: e.target.value })} placeholder="粘贴本次要交给模型的资料，说明各字段的写法或字数。" /></label>
            <p className="break-words text-xs text-ink-secondary">发送范围：以上资料及空字段名称和类型（{pending.map(f => f.name).join('、') || '无'}）。模板原件、图片、已填值留在本机。</p>
            {cloud && <label className="flex items-center gap-2"><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />本次允许发送上述内容到云端</label>}
            <button className="work-command justify-self-start" disabled={!profileId || !pending.length || !draft.instructions.trim() || cloud && !consent} onClick={suggest}>生成补填建议</button>
          </div>
        </details>
        {!!suggestions.size && <section className="grid gap-2 rounded-lg border border-line p-3" aria-label="待采纳建议">
          <h3 className="font-semibold">待确认 · {suggestions.size} 项</h3>
          {[...suggestions].map(([key, text]) => <div key={key} className="flex items-start gap-2 border-t border-line pt-2"><div className="min-w-0 flex-1"><strong>{key}</strong><p className="max-h-48 overflow-auto whitespace-pre-wrap break-words">{text}</p></div>
            <button className="work-command" onClick={() => writeValues(new Map([[key, text]]))}>采纳</button></div>)}
          <div className="flex flex-wrap gap-2"><button className="work-command" onClick={() => writeValues(suggestions)}>采纳全部</button><button className="work-command" onClick={() => setSuggestions(new Map())}>舍弃剩余建议</button></div>
        </section>}
        <div className="flex flex-wrap items-center gap-3"><h2 className="font-semibold">字段预览 · 已填 {fields.length - missing.length} / {fields.length}</h2>
          {!!pages.length && <select className="work-input max-w-44" aria-label="按幻灯片预览" value={page} onChange={e => setPage(e.target.value)}><option value="">全部页面</option>{pages.map(p => <option key={p}>{p}</option>)}</select>}
          <button className="work-command" onClick={() => setOnlyMissing(onlyMissing ? undefined : new Set(missing.map(f => f.name)))}>{onlyMissing ? '全部字段' : '定位待填项'}</button>
        </div>
        {visible.map(field => {
          const { name, type, places, count } = field, picture = pictures.get(name);
          return <div key={name} className="grid min-w-0 gap-2 border-t border-line pt-3 sm:grid-cols-[minmax(130px,1fr)_minmax(0,2fr)]">
            <div className="min-w-0 break-words"><h3 className="font-medium">{name} · {type === 'image' ? '图片' : type === 'number' ? '数值' : type === 'date' ? '日期' : '文字'}</h3>
              <p className="mt-1 text-xs text-ink-secondary">{places.slice(0,3).join('、')}{places.length > 3 ? ' 等' : ''} · {count} 处</p></div>
            {type === 'image' ? <div className="grid min-w-0 gap-2">
              {picture && <div className="flex flex-wrap items-center gap-2"><img className="h-20 max-w-40 object-contain" src={picture.dataUrl} alt={name} /><button className="work-command" onClick={() => attach(name)}>移除替换图</button></div>}
              <input className="work-input w-full" type="file" accept="image/png,image/jpeg,image/webp" aria-label={'替换图片：' + name} onChange={e => {
                const file = e.target.files?.[0]; e.target.value = '';
                if (file) void run('读取图片', async (_, current) => { const [image] = await readWorkImages([file], true); if (current()) attach(name, image); });
              }} />
              <StudioLibrary onImage={image => attach(name, image)} />
            </div> : <textarea className="work-input min-w-0 resize-y" rows={type === 'text' ? 2 : 1} aria-label={'填写：' + name} aria-invalid={invalid.includes(field) || invalidDates.includes(field)}
              maxLength={32000} value={values.get(name) ?? ''} onChange={e => writeValues(new Map([[name, e.target.value]]))} placeholder={type === 'number' ? '纯数字，最多 15 位有效数字' : type === 'date' ? '如 2026-12-31 或 2026-12-31 14:30' : '填写内容或让模型补填'} />}
          </div>;
        })}
        {!visible.length && <p>当前范围内没有待填写的字段。</p>}
        {!!invalid.length && <p className="text-danger" role="alert">请检查数字：{invalid.map(f => f.name).join('、')}，最多 15 位有效数字。</p>}
        {!!invalidDates.length && <p className="text-danger" role="alert">请检查日期：{invalidDates.map(f => f.name).join('、')}。使用年-月-日，可带时分秒，年份不能早于 {plan.use1904 ? '1904' : '1900'}。</p>}
        {!!long.length && <p className="text-ink-secondary">以下字段文字较长，可能超出原版面，请在导出后核对：{long.map(f => f.name).join('、')}。</p>}
        {plan.formula && <p className="text-ink-secondary">原公式保留，打开副本时请在 Excel 中核对重新计算的结果。</p>}
        {!!missing.length && <label className="flex items-center gap-2"><input type="checkbox" checked={keep} onChange={e => setKeep(e.target.checked)} />保留未填写的 {missing.length} 项原占位符或原图</label>}
        <div className="flex flex-wrap items-center gap-2 border-t border-line pt-3"><button className="work-command bg-brand text-white" onClick={download}
          disabled={!!invalid.length || !!invalidDates.length || !!missing.length && !keep || missing.length === fields.length || !!suggestions.size}><Download size={16} />导出 {format.toUpperCase()} 副本</button>
          <Hint label="模板导出">仅替换标记的位置，导出明文副本。保留原文件的其他内容，可能含隐藏数据、原图或链接；分享前请用 Office 核对版面、公式和文件属性。</Hint>
          {notice && <span role="status" className="text-xs text-ink-secondary">{notice}</span>}</div>
      </>}
    </fieldset>}
  </section>;
}
