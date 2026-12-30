import { useVisionChoice } from './useVisionChoice';
import { ImagePreflight } from './ImagePreflight';
import { useImagePreflight } from '@/hooks/useImagePreflight';
import { StudioLibrary } from './StudioLibrary';
import { useProject } from './ProjectPicker';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Download, ImagePlus, Loader2, Play, RotateCcw, Trash2 } from 'lucide-react';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import { useAuthStore } from '@/store/authStore';
import { useImageIntake } from '@/hooks/useImageIntake';
import type { TaskRun, WorkImage } from '@/types/workbench';
import { newWebAsset, restoreWebAssets, webManifest, WEB_SPEC, type WebAsset } from '@/officeTasks/webAssets';
import { generatedHtmlDocument } from '@/officeTasks/html';
import { WebPagePreview } from './WebPagePreview';
import { ImageGenerator } from './ImageGenerator';
import { WebDesignCanvas } from './WebDesignCanvas';
import { Hint } from './Hint';
import {
  arrangeWebComponents, createWebComponent, defaultWebComponents, initialColors, layouts, normalizeWebComponents,
  webComponentKinds, type WebComponentKind, type WebComponentShape, type WebDesignColors, type WebDesignComponent, type WebLayoutId,
} from './webDesignerSchema';
const effects = [
  { id: 'reveal', label: '滚动触发' }, { id: 'linked', label: '滚动联动' }, { id: 'parallax', label: '视差滚动' },
  { id: 'sticky', label: '吸顶' }, { id: 'snap', label: '滚动吸附' }, { id: 'horizontal', label: '横向滚动' },
] as const;
type EffectId = typeof effects[number]['id'];
function downloadHtml(content: string, filename: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/html;charset=utf-8' }));
  const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Demo({ effect }: { effect: EffectId }) {
  const viewport = useRef<HTMLDivElement>(null), revealTarget = useRef<HTMLDivElement>(null);
  const [progress, setProgress] = useState(0), [offset, setOffset] = useState(0), [revealed, setRevealed] = useState(false);
  useEffect(() => {
    setRevealed(false);
    const root = viewport.current, target = revealTarget.current;
    if (effect !== 'reveal' || !root || !target) return;
    if (!('IntersectionObserver' in window)) { setRevealed(true); return; }
    const observer = new IntersectionObserver(entries => setRevealed(entries.some(entry => entry.isIntersecting)), { root, threshold: 0.3 });
    observer.observe(target); return () => observer.disconnect();
  }, [effect]);
  function onScroll(event: React.UIEvent<HTMLDivElement>) {
    const node = event.currentTarget, distance = node.scrollHeight - node.clientHeight;
    setProgress(distance > 0 ? node.scrollTop / distance : 0);
    if (effect === 'parallax') setOffset(Math.min(40, node.scrollTop * 0.18));
  }
  return <div className="overflow-hidden border border-line" aria-label={`${effects.find(item => item.id === effect)?.label}动画示例`}>
    {effect === 'linked' && <div className="h-1 bg-muted"><div className="h-full bg-brand" style={{ width: `${Math.round(progress * 100)}%`, transition: 'width 80ms linear' }} /></div>}
    <div ref={viewport} onScroll={onScroll} className={`h-48 overflow-auto bg-surface ${effect === 'snap' ? 'scroll-smooth' : ''}`}>
      {effect === 'sticky' && <div className="sticky top-0 z-10 border-b border-line bg-surface px-3 py-2 text-xs font-medium">吸顶导航 · 滚动内容查看固定位置</div>}
      {effect === 'horizontal' ? <div className="flex h-full snap-x snap-mandatory items-center gap-3 overflow-x-auto px-4">{['01 · 概览', '02 · 方案', '03 · 成果', '04 · 联系'].map(item => <div key={item} className="flex h-32 w-48 shrink-0 snap-center items-end border border-line bg-muted p-3 text-sm">{item}</div>)}</div> :
        effect === 'snap' ? <div className="h-full snap-y snap-mandatory overflow-y-auto">{['滚动到这里吸附', '第二个内容区', '第三个内容区'].map((item, index) => <div key={item} className="flex h-full snap-start items-center justify-center border-b border-line px-4 text-sm" style={{ color: index === 1 ? '#187a72' : undefined }}>{item}</div>)}</div> :
        <div className="grid min-h-[460px] content-start gap-3 p-4">
          <div className="flex h-36 items-center justify-center border border-line bg-muted text-sm">向下滚动体验：{effects.find(item => item.id === effect)?.label}</div>
          <div ref={revealTarget} className={`flex h-28 items-center justify-center border border-line bg-muted text-sm transition-all duration-700 ${effect === 'reveal' && !revealed ? 'translate-y-6 opacity-20' : ''}`} style={effect === 'parallax' ? { transform: `translateY(${-offset}px)` } : undefined}>{effect === 'parallax' ? '内容以不同速度移动' : '动画内容进入视口'}</div>
          <div className="flex h-28 items-center justify-center border border-line text-sm">继续滚动</div>
        </div>}
    </div>
    {effect === 'linked' && <p className="border-t border-line px-3 py-2 text-xs text-ink-secondary">滚动进度 {Math.round(progress * 100)}%</p>}
  </div>;
}

export function WebDesigner({ focus }: { focus?: { id: string } }) {
  const store = useWorkbenchStore(), userId = useAuthStore(state => state.isAuthenticated ? state.user?.id : undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const [layout, setLayout] = useState<WebLayoutId>('custom');
  const [colors, setColors] = useState<WebDesignColors>(initialColors);
  const [components, setComponents] = useState<WebDesignComponent[]>(() => structuredClone(defaultWebComponents));
  const [selectedComponentId, setSelectedComponentId] = useState(defaultWebComponents[1].id);
  const [newComponentKind, setNewComponentKind] = useState<WebComponentKind>('text');
  const [selectedEffects, setSelectedEffects] = useState<EffectId[]>(['reveal', 'sticky']);
  const [demoEffect, setDemoEffect] = useState<EffectId>('reveal');
  const [pageName, setPageName] = useState('新网页');
  const [brief, setBrief] = useState('');
  const [sampleText, setSampleText] = useState('把你希望展示的标题、介绍或按钮文案放在这里。');
  const [assets, setAssets] = useState<WebAsset[]>([]);
  const images = useMemo(() => assets.map(asset => asset.image), [assets]);
  const replacing = useRef<string>();
  const navigation = useRef(0);
  const opened = useRef<typeof focus>();
  const [profileId, setProfileId] = useState('');
  const [consent, setConsent] = useState(false);
  const [view, setView] = useState<'canvas' | 'result' | 'code'>('canvas');
  const [textOnly, setTextOnly] = useState(false);
  const plan = useImagePreflight(images, textOnly ? 'text' : 'vision');
  const [busy, setBusy] = useState(false);
  const [selectedTaskId, setSelectedTaskId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [versionId, setVersionId] = useState('');
  const tasks = store.taskRuns.filter(item => item.type === 'document.generate-markdown' && item.sourceName === WEB_SPEC);
  const task = tasks.find(item => item.id === selectedTaskId);
  const versions = task ? store.artifacts.filter(a => a.kind === 'markdown' && a.taskId === task.id && task.artifactIds.includes(a.id))
    .sort((a, b) => b.version - a.version) : [];
  const artifact = versions.find(item => item.id === versionId) ?? versions[0];
  const cloud = profileId === ACCOUNT_MODEL_ID || ['relay', 'direct'].includes(store.profiles.find(item => item.id === profileId)?.mode || '');
  const vision = useVisionChoice(profileId, plan.sources.length > 0, setConsent);

  const { generatedHtml, htmlError } = useMemo(() => {
    if (!artifact || !task) return {};
    try { return { generatedHtml: generatedHtmlDocument(artifact.content, task) }; }
    catch (e) { return { htmlError: e instanceof Error ? e.message : '无法读取网页代码。' }; }
  }, [artifact, task]);
  const missing = components.filter(c => c.imageId && !assets.some(a => a.id === c.imageId));
  const snapshot = { pageName, brief, sampleText, layout, colors, components, selectedEffects, selectedComponentId,
    textOnly, ...webManifest(assets) };
  const palette = { '--web-primary': colors.primary, '--web-secondary': colors.secondary, '--web-background': colors.background, '--web-text': colors.text, '--web-surface': colors.surface, '--web-button': colors.button } as React.CSSProperties;
  const selectedComponent = components.find(item => item.id === selectedComponentId) ?? components[0];
  useEffect(() => { setConsent(false); }, [profileId, userId, store.accountModel, images, textOnly, components, brief, colors, sampleText, layout, selectedEffects, pageName]);

  function leaveResult() {
    navigation.current++;
    setSelectedTaskId(''); setVersionId(''); setView('canvas'); setError(''); setNotice(''); setConsent(false);
  }
  const project = useProject('web', pageName, snapshot, images, (draft, originals) => {
    if (![draft.pageName, draft.brief, draft.sampleText].every(x => typeof x === 'string') || !draft.colors || !Array.isArray(draft.selectedEffects)) throw new Error();
    const restored = restoreWebAssets(draft, originals);
    leaveResult();
    setPageName(draft.pageName); setBrief(draft.brief); setSampleText(draft.sampleText); setLayout(draft.layout);
    setColors(draft.colors); setComponents(normalizeWebComponents(draft.components, restored)); setSelectedComponentId(draft.selectedComponentId);
    setSelectedEffects(draft.selectedEffects); setAssets(restored); setTextOnly(!!draft.textOnly);
  }, () => {
    setLayout('custom'); setColors(initialColors); setComponents(structuredClone(defaultWebComponents)); setSelectedComponentId(defaultWebComponents[1].id);
    leaveResult(); setSelectedEffects(['reveal','sticky']); setAssets([]); setPageName('新网页'); setBrief(''); setSampleText(''); setTextOnly(false);
  });
  function updateComponent(id: string, changes: Partial<WebDesignComponent>) {
    setComponents(current => current.map(item => item.id === id ? { ...item, ...changes } : item));
  }

  const intake = useImageIntake(project.id, incoming => addImages(incoming, replacing.current), setError);
  function addImages(incoming: WorkImage[], replaceId?: string) {
    if (!incoming.length) return;
    if (replaceId && (incoming.length !== 1 || !assets.some(a => a.id === replaceId))) {
      setError('替换的素材已变化，请重新选择。'); return;
    }
    const next = replaceId ? assets.map(a => a.id === replaceId ? { ...a, image: incoming[0] } : a)
      : [...assets, ...incoming.map(newWebAsset)];
    if (next.length > 50 || next.reduce((n, item) => n + item.image.bytes, 0) > 128 * 1024 * 1024) {
      setError('网页最多 50 张原图，合计 128 MiB。'); return;
    }
    if (!assets.length) setComponents(current => current.map(c => c.bindFirst
      ? { ...c, imageId: next[0].id, bindFirst: undefined } : c));
    setConsent(false); setAssets(next); setError(''); setView('canvas');
  }
  function chooseImage(id?: string) {
    if (!fileInput.current) return;
    replacing.current = id;
    fileInput.current.multiple = !id;
    fileInput.current.click();
  }
  function duplicate() {
    const title = pageName.slice(0, 75) + ' · 副本';
    try {
      project.saveCopy(title, { ...snapshot, pageName: title });
      setNotice('已复制为独立草稿，修改只影响副本。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '复制失败。'); }
  }
  function toggleEffect(id: EffectId) {
    setSelectedEffects(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]);
  }
  function reuseDesign(source?: TaskRun) {
    if (!source?.sourceContent) { setError('原网页设计设置不可用。'); return; }
    try {
      const design = JSON.parse(source.sourceContent) as Partial<typeof snapshot> & { effects?: EffectId[] };
      const originals = source.referenceImages ?? [];
      const restored = restoreWebAssets(design, originals);
      const restoredComponents = normalizeWebComponents(design.components, restored);
      const title = source.title.replace(/^网页设计：/, '').slice(0, 80) || '新网页';
      const text = (value: unknown, limit: number) => typeof value === 'string' ? value.slice(0, limit) : '';
      const nextColors = { ...initialColors };
      for (const key of Object.keys(initialColors) as (keyof WebDesignColors)[]) {
        const value = design.colors?.[key];
        if (typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value)) nextColors[key] = value;
      }
      project.saveCopy(title, { pageName: title, brief: text(design.brief, 4000), sampleText: text(design.sampleText, 10000),
        layout: layouts.find(item => item.id === design.layout)?.id ?? 'custom', colors: nextColors,
        components: restoredComponents, selectedComponentId: restoredComponents[0]?.id ?? '',
        selectedEffects: effects.filter(e => Array.isArray(design.effects) && design.effects.includes(e.id)).map(e => e.id),
        textOnly: design.textOnly === true, ...webManifest(restored) }, originals);
      setProfileId(store.profiles.some(item => item.id === source.profileId) || source.profileId === ACCOUNT_MODEL_ID ? source.profileId : '');
      setNotice('已从生成时的设计和原图创建独立草稿。手动修改的 HTML 保留在原版本。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法读取已保存的设计设置。'); }
  }
  useEffect(() => {
    if (!focus || opened.current === focus) return;
    opened.current = focus;
    reuseDesign(tasks.find(item => item.id === focus.id));
  });

  async function generate(event: React.FormEvent) {
    event.preventDefault();
    if (missing.length || vision.blocked || !plan.copies || intake.reading || busy || !profileId || (cloud && !consent)) return;
    const visit = ++navigation.current;
    setBusy(true); setError(''); setNotice(''); setConsent(false);
    const design = {
      layout,
      colors,
      components: components.map(c => ({ ...c, bindFirst: undefined,
        ...(c.imageId ? { imageSrc: 'asset://' + c.imageId } : {}) })),
      effects: selectedEffects,
      brief: brief.trim(),
      sampleText: sampleText.trim(),
      textOnly, ...webManifest(assets),
    };
    const instruction = [
      '生成一份完整、可独立运行的单文件 HTML 网页，请只输出一个 ```html 代码块。不要引用 CDN、外部字体或外部图片，不要联网。',
      '使用原生 HTML/CSS/JavaScript，响应式适配手机。实现我选择的滚动效果，并尊重 prefers-reduced-motion。脚本只使用普通 DOM 和内存状态，不访问 localStorage、sessionStorage、Cookie、parent 或 top。',
      '图片使用 source.content 中 images[].src 的完整地址（asset:// 开头），保持编号不变。组件指定 imageSrc 时必须照写。应用在本机嵌入原图，不能猜测或创建其他素材地址。没有素材时不要输出占位图片。',
      '按 source JSON 中每个组件的类型、画布坐标与尺寸、形状、前景/背景色、content 和 description 生成网页，并保留组件之间的布局关系。组件 description 是设计说明，content 是展示文本；组件不能遗漏。优先使用组件绑定的素材地址。文字样例与颜色、滚动效果也必须遵循。',
      `网页需求：${brief.trim()}`,
    ].join('\n');
    const spec = JSON.stringify(design);
    const prior = new Set(store.taskRuns.map(item => item.id));
    const pending = store.startDocumentTask(profileId, { ...vision.input, title: `网页设计：${pageName.trim() || '新网页'}`, instruction, outputFormat: 'html', sourceName: 'web-design-spec.json', sourceContent: spec, referenceImages: images, textOnly }, consent);
    queueMicrotask(() => {
      if (visit !== navigation.current) return;
      const created = useWorkbenchStore.getState().taskRuns.find(item => item.sourceName === WEB_SPEC && !prior.has(item.id));
      if (created) { setSelectedTaskId(created.id); setVersionId(''); }
    });
    try { const id = await pending; if (visit !== navigation.current) return; setVersionId(''); setSelectedTaskId(id); setView('result'); setNotice('网页代码已保存到本机任务记录。'); }
    catch (reason) { if (visit === navigation.current) setError(reason instanceof Error ? reason.message : '网页生成失败。'); }
    finally { setBusy(false); }
  }

  return <div className="min-h-0 flex-1 overflow-auto p-4 sm:p-6">
    <div className="mx-auto grid max-w-7xl gap-6 xl:grid-cols-[minmax(340px,0.9fr)_minmax(480px,1.1fr)]">
      <form className="grid content-start gap-5" onSubmit={generate}>
        <div className="flex items-center gap-1"><h1 className="text-xl font-semibold">AI 网页设计</h1><Hint label="网页设计">调整版式、色彩、滚动效果和素材，生成可下载的独立网页。组件可在预览画布移动和缩放，文本说明会随设计一起交给模型。</Hint></div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}{notice && <p role="status" className="text-sm text-ink-secondary">{notice}</p>}
        {project.picker}
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="work-command" disabled={intake.reading} onClick={duplicate}>复制为新草稿</button>
          {!!tasks.length && <>
            <label className="work-label min-w-0 flex-1 basis-48">已生成网页
              <select aria-label="已生成网页" className="work-input" value={task?.id ?? ''} onChange={event => {
                leaveResult(); setSelectedTaskId(event.target.value); if (event.target.value) setView('result');
              }}>
                <option value="">选择历史网页</option>
                {tasks.map(item => <option key={item.id} value={item.id}>{item.title} · {item.status === 'succeeded' ? '已完成' : item.status === 'running' ? '生成中' : '待检查'} · {new Date(item.createdAt).toLocaleString()}</option>)}
              </select>
            </label>
            <button type="button" className="work-command self-end" disabled={!task || intake.reading} onClick={() => reuseDesign(task)}><RotateCcw size={15} />复用设计</button>
          </>}
        </div>
        <label className="work-label">网页名称<input className="work-input" value={pageName} maxLength={80} onChange={event => setPageName(event.target.value)} /></label>
        <label className="work-label">网页需求<textarea className="work-input min-h-24 resize-y" required maxLength={4000} value={brief} onChange={event => setBrief(event.target.value)} placeholder="例如：为一家植物工作室设计简洁的品牌首页，介绍服务并提供预约入口。" /></label>
        <fieldset className="grid gap-2"><legend className="mb-2 text-sm font-medium">排版起点</legend><div className="grid grid-cols-2 gap-2">{layouts.map(item => <button key={item.id} type="button" aria-pressed={layout === item.id} className={`grid min-h-16 content-center gap-1 border px-3 py-2 text-left text-sm ${layout === item.id ? 'border-brand bg-muted' : 'border-line'}`} onClick={() => { setLayout(item.id); setComponents(current => arrangeWebComponents(current, item.id)); }}><span className="font-medium">{item.label}</span><span className="text-xs text-ink-secondary">{item.description}</span></button>)}</div></fieldset>
        <fieldset className="grid gap-3 border-t border-line pt-4"><legend className="text-sm font-medium">组件与图层</legend>
          <div className="flex gap-2"><label className="work-label min-w-0 flex-1">添加组件<select aria-label="添加组件类型" className="work-input" value={newComponentKind} disabled={busy || components.length >= 16} onChange={event => setNewComponentKind(event.target.value as WebComponentKind)}>{webComponentKinds.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label><button type="button" className="work-command self-end" disabled={busy || components.length >= 16} onClick={() => { const component = createWebComponent(newComponentKind, components.length, assets[0]?.id); setComponents(current => [...current, component]); setSelectedComponentId(component.id); }}><ImagePlus size={15} />添加</button></div>
          <div className="grid max-h-40 gap-1 overflow-auto" aria-label="组件图层">{components.map((component, index) => <div key={component.id} className={`flex min-w-0 items-center gap-1 border px-1 ${selectedComponent?.id === component.id ? 'border-brand bg-muted' : 'border-line'}`}><button type="button" aria-pressed={selectedComponent?.id === component.id} className="min-w-0 flex-1 truncate px-2 py-2 text-left text-xs" onClick={() => setSelectedComponentId(component.id)}>{index + 1}. {component.label} · {webComponentKinds.find(item => item.id === component.kind)?.label}</button><button type="button" className="work-icon" title={`删除${component.label}`} aria-label={`删除${component.label}`} disabled={busy} onClick={() => { const next = components.filter(item => item.id !== component.id); setComponents(next); if (selectedComponentId === component.id) setSelectedComponentId(next[0]?.id ?? ''); }}><Trash2 size={14} /></button></div>)}</div>
          {selectedComponent && <div className="grid gap-3 border-t border-line pt-3">
            <label className="work-label">组件名称<input className="work-input" value={selectedComponent.label} maxLength={60} onChange={event => updateComponent(selectedComponent.id, { label: event.target.value })} /></label>
            <label className="work-label">组件展示内容<textarea className="work-input min-h-20 resize-y" maxLength={2000} value={selectedComponent.content} onChange={event => updateComponent(selectedComponent.id, { content: event.target.value })} /></label>
            <label className="work-label">组件设计说明<textarea className="work-input min-h-16 resize-y" maxLength={800} value={selectedComponent.description} onChange={event => updateComponent(selectedComponent.id, { description: event.target.value })} placeholder="说明组件用途、风格、内容层级或交互方式" /></label>
            <label className="work-label">组件形状<select className="work-input" value={selectedComponent.shape} onChange={event => updateComponent(selectedComponent.id, { shape: event.target.value as WebComponentShape })}><option value="rectangle">直角矩形</option><option value="rounded">圆角</option><option value="pill">胶囊</option><option value="circle">圆形</option><option value="outline">虚线边框</option></select></label>
            {selectedComponent.kind === 'image' && <label className="work-label">展示图片
              <select aria-label="展示图片" className="work-input" value={selectedComponent.imageId ?? (selectedComponent.bindFirst ? 'first' : '')}
                onChange={event => updateComponent(selectedComponent.id, { imageId: event.target.value || undefined, bindFirst: undefined })}>
                <option value="">暂不绑定图片</option>
                {selectedComponent.bindFirst && <option disabled value="first">添加后绑定首张图片</option>}
                {missing.includes(selectedComponent) && <option disabled value={selectedComponent.imageId}>原图已移除，请重选</option>}
                {assets.map(({ id, image }, index) => <option key={id} value={id}>{index + 1}. {image.name}</option>)}
              </select>
            </label>}
            <div className="grid grid-cols-2 gap-3">{([['background', '组件底色'], ['color', '组件文字色']] as const).map(([key, label]) => <label key={key} className="flex min-w-0 items-center gap-2 text-xs"><input aria-label={label} type="color" value={selectedComponent[key]} onChange={event => updateComponent(selectedComponent.id, { [key]: event.target.value })} className="h-8 w-10 cursor-pointer border-0 bg-transparent p-0" /><span className="truncate">{label}</span></label>)}</div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-2">{([['x', '水平位置', 0, Math.max(0, 100 - selectedComponent.width)], ['y', '垂直位置', 0, Math.max(0, 100 - selectedComponent.height)], ['width', '宽度', 12, Math.max(12, 100 - selectedComponent.x)], ['height', '高度', 8, Math.max(8, 100 - selectedComponent.y)]] as const).map(([key, label, min, max]) => <label key={key} className="grid min-w-0 gap-1 text-xs"><span className="flex justify-between gap-2"><span>{label}</span><span>{Math.round(selectedComponent[key])}%</span></span><input aria-label={label} type="range" min={min} max={max} step={1} value={Math.round(selectedComponent[key])} onChange={event => updateComponent(selectedComponent.id, { [key]: Number(event.target.value) })} /></label>)}</div>
          </div>}
          {!components.length && <p className="text-xs text-ink-secondary">画布为空。添加组件开始排版。</p>}
        </fieldset>
        <fieldset className="grid gap-3"><legend className="text-sm font-medium">页面配色</legend><div className="grid grid-cols-2 gap-3">{([['primary', '主色'], ['secondary', '副色'], ['background', '页面底色'], ['text', '文字'], ['surface', '内容底色'], ['button', '按钮']] as const).map(([key, label]) => <label key={key} className="flex items-center gap-2 text-sm"><input aria-label={label} type="color" value={colors[key]} onChange={event => setColors(current => ({ ...current, [key]: event.target.value }))} className="h-9 w-11 cursor-pointer border-0 bg-transparent p-0" /><span>{label}</span><code className="ml-auto text-xs text-ink-secondary">{colors[key]}</code></label>)}</div></fieldset>
        <fieldset className="grid gap-2"><legend className="text-sm font-medium">滚动效果</legend><div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{effects.map(item => <label key={item.id} className="flex items-center gap-2 border border-line px-2 py-2 text-sm"><input type="checkbox" checked={selectedEffects.includes(item.id)} onChange={() => toggleEffect(item.id)} />{item.label}</label>)}</div><label className="work-label mt-1">动画示例<select aria-label="动画示例" className="work-input" value={demoEffect} onChange={event => setDemoEffect(event.target.value as EffectId)}>{effects.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label><Demo effect={demoEffect} /></fieldset>
        <label className="work-label">示例文字<textarea className="work-input min-h-24 resize-y" maxLength={10000} value={sampleText} onChange={event => setSampleText(event.target.value)} /></label>
        <ImageGenerator contextKey={project.id} disabled={busy || intake.reading || images.length >= 50} onImage={image => addImages([image])} />
        <StudioLibrary disabled={busy || intake.reading || images.length >= 50} onImage={image => addImages([image])} />
        <section className="grid gap-2" aria-label="网页图片素材"><div className="flex items-center justify-between"><span className="text-sm font-medium">图片素材</span><button type="button" className="work-command" disabled={busy || intake.reading || images.length >= 50} onClick={() => chooseImage()}><ImagePlus size={16} />添加图片</button><input ref={fileInput} hidden type="file" accept="image/png,image/jpeg,image/webp" multiple aria-label="选择网页图片" onChange={event => { setConsent(false); void intake.open(event.currentTarget, replacing.current ? 1 : 50 - images.length); }} /></div>
          {!!assets.length && <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">{assets.map(({ id, image }, i) =>
            <figure key={id} className="relative min-w-0 rounded border border-line bg-surface p-1.5">
              <img className="h-20 w-full rounded object-contain" src={image.dataUrl} alt={image.name} />
              <figcaption className="my-1 truncate text-xs" title={image.name}>{i + 1}. {image.name}</figcaption>
              <div className="flex flex-wrap items-center gap-1 text-xs">
                <button type="button" className="work-command" disabled={intake.reading || busy}
                  aria-label={'替换第 ' + (i + 1) + ' 张图片'} onClick={() => chooseImage(id)}>替换</button>
                {i > 0 && <button type="button" className="work-command" disabled={intake.reading || busy}
                  aria-label={'置顶第 ' + (i + 1) + ' 张图片'} onClick={() => {
                    setConsent(false); setAssets([assets[i], ...assets.filter(a => a.id !== id)]);
                  }}>置顶</button>}
                <button type="button" className="work-icon absolute right-1 top-1 bg-surface" title={'移除 ' + image.name}
                  aria-label={'移除 ' + image.name} disabled={intake.reading || busy} onClick={() => {
                    setConsent(false); setAssets(current => current.filter(a => a.id !== id)); setView('canvas');
                  }}><Trash2 size={14} /></button>
              </div>
            </figure>)}</div>}
          {!!missing.length && <div className="space-y-2 rounded border border-line p-2 text-xs" role="alert">
            <p>以下组件缺少原图。选择组件后重新绑定，或选择“暂不绑定图片”。</p>
            {missing.map(item => <button type="button" className="work-command" key={item.id} onClick={() => {
              setSelectedComponentId(item.id); setView('canvas');
            }}>{item.label || '图片组件'} · 重新绑定</button>)}
          </div>}
          <p className="text-xs text-ink-secondary">原图保留在本机用于离线网页；模型最多接收前 3 张的视觉副本。</p><label className="text-sm"><input type="checkbox" checked={textOnly} onChange={e => setTextOnly(e.target.checked)} /> 只发送文字和素材清单</label>
          {intake.reading ? <p role="status" className="text-xs">正在读取网页图片…</p> : <ImagePreflight plan={plan} />}

        </section>
        <label className="work-label">网页生成模型<select aria-label="网页生成模型" className="work-input" required value={profileId} onChange={event => { setProfileId(event.target.value); setConsent(false); }}><option value="">请选择模型</option>{store.profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {profile.model}</option>)}{vision.option}{store.accountModel && <option value={ACCOUNT_MODEL_ID}>账号云端模型 · {store.accountModel.model}</option>}</select></label>
        {vision.control}
        {!vision.blocked && cloud && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-1" disabled={intake.reading || !plan.copies} checked={consent} onChange={event => setConsent(event.target.checked)} /><span>允许本次将需求、样例文字、颜色设置{plan.sources.length > 0 ? '和上述图片内容' : ''}发送给云端模型；可能产生费用。</span></label>}
        {profileId && store.profiles.find(item => item.id === profileId)?.mode === 'local' && <p className="text-xs text-ink-secondary">请求发送到已配置的本机模型地址；其背后的服务是否离线取决于你的设置。</p>}
        <button type="submit" className="work-command justify-self-start bg-brand text-white" disabled={!!missing.length || !plan.copies || intake.reading || busy || vision.blocked || !profileId || !brief.trim() || cloud && !consent}><Play size={16} />{busy ? <><Loader2 size={15} className="animate-spin" />正在生成</> : '生成网页代码'}</button>
      </form>
      <section className="grid min-w-0 content-start gap-3" aria-label="网页预览与代码">
        <div className="flex flex-wrap items-center gap-2 border-b border-line pb-2">
          <h2 className="min-w-0 flex-1 text-sm font-semibold">{view === 'canvas' ? '设计画布' : view === 'code' ? '代码' : '生成结果预览'}</h2>
          {generatedHtml && artifact && task && view !== 'canvas' && <button type="button" className="work-command"
            onClick={() => downloadHtml(generatedHtml, (task.title.replace(/^网页设计：/, '').replace(/[<>:"/\\|?*]/g, '_') || 'web-page') + '-v' + artifact.version + '.html')}>
            <Download size={15} />下载 HTML</button>}
        </div>
        {artifact && task && <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 truncate" title={task.title}>历史成果 · {task.title.replace(/^网页设计：/, '')}</span>
          <select className="work-input w-auto" aria-label="网页代码版本" value={artifact.id} onChange={e => {
            setVersionId(e.target.value); if (view === 'canvas') setView('result');
          }}>
            {versions.map(v => <option key={v.id} value={v.id}>版本 {v.version}{v === versions[0] ? ' · 最新' : ''}</option>)}
          </select>
        </div>}
        {task && <div className="flex flex-wrap gap-1">{(['canvas','result','code'] as const).map((mode, index) => <button type="button" key={mode} disabled={mode === 'code' && !artifact} className="work-command aria-pressed:bg-brand-light" aria-pressed={view === mode} onClick={() => setView(mode)}>{['画布','预览','代码'][index]}</button>)}</div>}
        {(view === 'code' || view === 'result' && htmlError) && artifact ? <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words">{artifact.content}</pre> : view === 'result' && generatedHtml ? <WebPagePreview key={artifact?.id} html={generatedHtml} /> : view === 'result' ? <p className="text-sm text-ink-secondary">{task?.status === 'running' ? '正在生成网页…' : '此任务还没有可预览的网页。'}</p> :
          <div className="grid gap-2"><div className="flex items-center justify-between gap-2"><span className="text-xs text-ink-secondary">{components.length} / 16 个组件</span><span className="text-xs text-ink-secondary">{layouts.find(option => option.id === layout)?.label}</span></div><div style={{ ...palette, backgroundColor: colors.background, color: colors.text }}><WebDesignCanvas components={components} images={assets} selectedId={selectedComponentId} onSelect={setSelectedComponentId} onChange={setComponents} /></div></div>}
        {task?.error && view !== 'canvas' && artifact === versions[0] && <p role="alert" className="text-sm text-danger">{task.error}</p>}
        {htmlError && view !== 'canvas' && <p role="alert" className="text-sm text-danger">{htmlError} 可在文档生成 → 任务详情中编辑新版本。</p>}
      </section>
    </div>
  </div>;
}
