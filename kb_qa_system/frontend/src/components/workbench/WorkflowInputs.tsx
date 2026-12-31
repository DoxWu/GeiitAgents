import { useEffect, useMemo, useRef, useState } from 'react';
import { FileUp, X } from 'lucide-react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { studioPictures } from '@/officeTasks/composition';
import type { GeneratedWorkImage, LocalDocument, WorkImage } from '@/types/workbench';
import { openReference, referenceExcerpt, referenceSnapshot } from '@/services/references';
import { useWorkbookPicker } from './useWorkbookPicker';
import { ReferenceReader } from './ReferenceReader';
import { NODE_LABELS, type WorkflowDefinition, type WorkflowInput, type WorkflowNode } from '@/workflows/definition';
import { acceptFiles, fileName, isFileNode, readWorkflowFile, validateInputFiles, type InputFileKind, type WorkflowFile } from '@/workflows/inputFiles';
import { Hint } from './Hint';
import { ImagePreflight } from './ImagePreflight';
import { useImagePreflight } from '@/hooks/useImagePreflight';

type Slot = WorkflowNode & { kind: InputFileKind };
type Option = { label: string; file: WorkflowFile; doc?: LocalDocument };
type Change = (nodeId: string, file?: WorkflowFile) => void;
type Library = Pick<ReturnType<typeof useWorkbenchStore.getState>, 'imageTasks' | 'artifacts' | 'taskRuns' | 'referenceDocuments'>;
function choices(node: Slot, store: Library) {
  const options: Option[] = [], nodeId = node.id;
  function picture(label: string, image?: GeneratedWorkImage) {
    if (image && image.mimeType !== 'image/svg+xml' && image.mimeType !== 'image/gif') {
      options.push({ label, file: { nodeId, kind: 'input_image', image: image as WorkImage } });
    }
  }
  if (node.kind === 'input_image') {
    for (const item of studioPictures(store.imageTasks ?? [])) picture('生图 · ' + item.name, item.image);
  }
  if (node.kind === 'input_document') {
    for (const ref of store.referenceDocuments ?? []) options.push({ label: '资料 · ' + ref.name, doc: referenceSnapshot(ref),
      file: { nodeId, kind: node.kind, name: ref.name, content: ref.content } });
    for (const item of store.artifacts) {
      if (item.kind !== 'markdown' || item.finishReason && item.finishReason !== 'stop') continue;
      const task = store.taskRuns.find(t => t.id === item.taskId);
      options.push({ label: (task?.title || '文稿') + ' · ' + item.name + ' v' + item.version, file: { nodeId, kind: node.kind, name: item.name, content: item.content } });
    }
  }
  for (const task of store.taskRuns) {
    if (node.kind === 'input_table') {
      const csv = task.chartInput?.csv || task.officeInput?.csv || task.workflow?.input.csv;
      if (csv) options.push({ label: '任务表格 · ' + task.title, file: { nodeId, kind: node.kind, name: task.title + '.csv', content: csv } });
    }
    if (node.kind === 'input_image') for (const image of task.referenceImages ?? []) picture(task.title + ' · ' + image.name, image);
    if (node.kind !== 'input_document') for (const file of task.workflow?.input.files ?? []) {
      if (file.kind === node.kind) options.push({ label: task.title + ' · ' + fileName(file), file: { ...file, nodeId } });
    }
  }
  return options;
}

function InputSlot({ node, file, change, active }: { active: boolean; node: Slot; file?: WorkflowFile; change: Change }) {
  const request = useRef(0), picker = useRef<HTMLInputElement>(null);
  const [notice, setNotice] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const workbook = useWorkbookPicker(active && node.kind === 'input_table');
  const [pending, setPending] = useState<LocalDocument>();
  const [sourceDoc, setSourceDoc] = useState<LocalDocument>();
  const { imageTasks, artifacts, taskRuns, referenceDocuments } = useWorkbenchStore();
  const options = useMemo(() => choices(node, { imageTasks, artifacts, taskRuns, referenceDocuments }), [node, imageTasks, artifacts, taskRuns, referenceDocuments]);
  useEffect(() => () => { request.current++; }, []);
  function reset() {
    request.current++; setPending(undefined); setSourceDoc(undefined); setNotice(''); setError(''); setBusy(false); change(node.id);
  }
  async function select(source: File | Option) {
    const xlsx = node.kind === 'input_table' && !('file' in source) && /\.xlsx$/i.test(source.name);
    if (!xlsx) workbook.reset();
    const previous = file;
    reset(); setBusy(true);
    const version = request.current, current = workbook.capture();
    try {
      if (node.kind === 'input_document') {
        const doc = 'file' in source ? source.doc ?? (source.file.kind === 'input_document'
          ? { name: source.file.name, content: source.file.content } : undefined) : await openReference(source);
        if (!current() || request.current !== version || !doc) return;
        if (doc.content.length > 50000) { setPending(doc); return; }
        const result = validateInputFiles([{ nodeId: node.id, kind: node.kind, name: doc.name, content: doc.content }])[0];
        change(node.id, result); setSourceDoc(doc); setNotice(doc.warnings?.join(' ') ?? ''); return;
      }
      if (xlsx) {
        const sheet = await workbook.pick(source);
        if (!current() || request.current !== version) return;
        if (!sheet) { if (previous) change(node.id, previous); return; }
        const table = validateInputFiles([{ nodeId: node.id, kind: 'input_table', name: source.name, content: sheet.csv }])[0];
        change(node.id, table); setNotice('工作表：' + sheet.sheetName + ' · ' + (sheet.notice ?? '')); return;
      }
      const result = 'file' in source ? { file: validateInputFiles([source.file])[0], notice: '' } : await readWorkflowFile(node.id, node.kind, source);
      if (!current() || request.current !== version) return;
      change(node.id, result.file); setNotice(result.notice);
    } catch (e) {
      if (current() && request.current === version) {
        if (previous && node.kind === 'input_table') change(node.id, previous);
        setError(e instanceof Error ? e.message : '无法读取文件。');
      }
    } finally { if (request.current === version) setBusy(false); }
  }
  const label = NODE_LABELS[node.kind];
  return <div className="min-w-0 space-y-2 rounded border border-line p-3 text-sm">
    <div className="flex items-center justify-between gap-2"><strong className="break-all">{node.title}</strong>
      {node.title !== label && <span className="shrink-0 text-xs text-ink-secondary">{label}</span>}
    </div>
    {file && <div className="flex min-w-0 items-center gap-2 rounded bg-muted p-2">
      {file.kind === 'input_image' && <img src={file.image.dataUrl} alt={file.image.name} className="h-14 w-16 shrink-0 rounded object-contain" />}
      <div className="min-w-0 flex-1"><p className="break-all">{fileName(file)}</p>
        {file.kind === 'input_image' ? <span className="text-xs text-ink-secondary">{Math.ceil(file.image.bytes / 1024)} KB</span>
          : <details><summary className="cursor-pointer text-xs text-ink-secondary">预览 · {file.content.length} 字符</summary>
            {file.kind === 'input_table' ? <textarea className="work-input mt-2 min-h-32 font-mono" maxLength={100000}
              aria-label={'校正表格 · ' + node.title} value={file.content}
              onChange={e => { change(node.id, { ...file, content: e.target.value }); setNotice('已手动修改，运行前会重新校验。'); }} />
              : <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs">{file.content}</pre>}</details>}
      </div>
      <button type="button" className="work-command" aria-label={'移除 ' + node.title} onClick={() => { workbook.reset(); reset(); }}><X size={16} /></button>
    </div>}
    <div className="flex flex-wrap items-center gap-2">
      {file && sourceDoc && <button type="button" className="work-command" onClick={() => { reset(); setPending(sourceDoc); }}>从当前材料选段</button>}
      <button type="button" className="work-command shrink-0" onClick={() => picker.current?.click()}><FileUp size={15} />{file ? '更换文件' : '本机文件'}</button>
      <input hidden type="file" aria-label={'选择文件 · ' + node.title} ref={picker} accept={acceptFiles[node.kind]} onChange={event => {
        const source = event.target.files?.[0]; event.target.value = ''; if (source) void select(source);
      }} />
      {node.kind === 'input_table' && workbook.controls(select, busy)}
      {options.length > 0 && <select aria-label={'工作台素材 · ' + node.title} className="work-input min-w-0 flex-1 basis-32" value="" onChange={e => {
        const choice = options[Number(e.target.value)]; if (choice) void select(choice);
      }}><option value="" disabled>从工作台选择</option>{options.map((option, i) => <option key={i} value={i}>{option.label}</option>)}</select>}
    </div>
    {pending && <ReferenceReader doc={pending} target="工作流" cancel={reset} onQuote={range => {
      const revision = pending.snapshot;
      if (revision && !referenceDocuments.some(r => r.id === revision.id && r.updatedAt === revision.updatedAt)) {
        reset(); setError('快照已更新或删除，请重新选择。'); return;
      }
      try {
        const content = referenceExcerpt(pending, range);
        const part = validateInputFiles([{ nodeId: node.id, kind: 'input_document', name: pending.name, content }])[0];
        change(node.id, part); setSourceDoc(pending); setPending(undefined); setNotice(pending.warnings?.join(' ') ?? '');
      } catch (e) { setError(e instanceof Error ? e.message : '请选择有效片段。'); }
    }} />}
    <p className="break-words text-xs text-ink-secondary">{node.kind === 'input_image' ? 'PNG、JPEG、WebP' : node.kind === 'input_document' ? 'DOCX、PPTX、PDF、MD、TXT · 提取正文' : 'CSV、XLSX · 可选表和范围，预览中可改数据'}</p>
    {(busy || notice) && <p role="status" className="text-xs text-ink-secondary">{busy ? '正在读取…' : notice}</p>}
    {error && <p role="alert" className="break-all text-xs text-danger">{error}</p>}
  </div>;
}

function StepImages({ title, images }: { title: string; images: WorkImage[] }) {
  const plan = useImagePreflight(images);
  return <div className="grid min-w-0 gap-1 text-xs">
    <span>{title} · 按连线顺序预估，仅执行到的分支会发送</span>
    {images.length > 3 ? <p className="text-danger">每个模型步骤最多 3 张图片，请拆分步骤。</p> : <ImagePreflight plan={plan} />}
  </div>;
}

export function WorkflowInputs({ graph, input, change, active = true }: { active?: boolean; graph: WorkflowDefinition; input: WorkflowInput; change: Change }) {
  const nodes = graph.nodes.filter(isFileNode);
  if (!nodes.length) return null;
  return <section aria-label="本次输入文件" className="min-w-0 space-y-2">
    <div className="flex items-center gap-2"><h3 className="font-medium">本次输入文件 · {input.files?.length ?? 0}/{nodes.length}</h3>
      <Hint label="工作流输入文件">文件按连线交给下游步骤。保存、导出和分享模板不包含这些附件。运行记录和触发器会在本机加密保存所选图片、提取的正文和表格快照。更换文件后请重新保存需要更新的触发器。</Hint>
    </div>
    <div className="grid min-w-0 gap-3 lg:grid-cols-2">{nodes.map(node => <InputSlot active={active} key={node.id + ':' + node.kind} node={node} file={input.files?.find(file => file.nodeId === node.id)} change={change} />)}</div>
    {graph.nodes.filter(node => ['generate_document', 'loop'].includes(node.kind)).map(node => {
      const images = graph.edges.filter(edge => edge.to === node.id).flatMap(edge => {
        const file = input.files?.find(f => f.nodeId === edge.from);
        return file?.kind === 'input_image' ? [file.image] : [];
      });
      return images.length ? <StepImages key={node.id} title={node.title} images={images} /> : null;
    })}
  </section>;
}
