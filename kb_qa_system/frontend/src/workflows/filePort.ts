import type { TaskRun, ToolRun, WorkArtifact } from '@/types/workbench';
import type { PptxDesignDeck } from '@/officeTasks/pptxDesign';
import { sha256Text } from '@/officeTasks/document';
import { fileInputs, validateWorkflow, type WorkflowDefinition, type WorkflowFileFormat, type WorkflowNode } from './definition';
import { checkedInputImage } from './inputFiles';
import { sourceCsv } from './tablePort';
import { WORKFLOW_SKIPPED_RESULT } from './executionPlan';
import { decodeBase64 } from '@/services/binaryBase64';

export interface FilePorts {
  taskId: string;
  graph: WorkflowDefinition;
  input?: import('./definition').WorkflowInput;
  results: Map<string, string>;
  artifacts: Map<string, WorkArtifact>;
  decks: Map<string, PptxDesignDeck>;
}
export const fileMime: Record<WorkflowFileFormat, string> = {
  png: 'image/png', svg: 'image/svg+xml', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

async function checkedArtifact(ports: FilePorts, source: WorkflowNode) {
  const item = ports.artifacts.get(source.id);
  if (!item || item.taskId !== ports.taskId || item.kind !== (source.kind === 'render_chart' ? 'svg' : 'markdown')
    || item.finishReason && item.finishReason !== 'stop' || await sha256Text(item.content) !== item.sha256) {
    throw new Error(source.title + '：原始成果缺失、不完整或摘要不匹配，请先核验此步骤。');
  }
  if (source.kind === 'input_document') {
    const file = ports.input?.files?.find(f => f.nodeId === source.id);
    if (file?.kind !== 'input_document' || file.content !== item.content) throw new Error('文档输入与原始成果不一致。');
  }
  return item;
}

async function assemble(ports: FilePorts, node: WorkflowNode, signal: AbortSignal) {
  const cached = ports.decks.get(node.id);
  if (cached) return cached;
  const sources = fileInputs(ports.graph, node.id).filter(n => ports.results.get(n.id) !== WORKFLOW_SKIPPED_RESULT);
  if (!sources.length) throw new Error('没有已执行的演示来源。');
  const items = [];
  for (const source of sources) {
    signal.throwIfAborted();
    if (source.kind === 'input_image') {
      const image = await checkedInputImage(ports.input, source.id, ports.results.get(source.id));
      items.push({ kind: 'image' as const, taskId: ports.taskId, name: source.title, image });
    } else items.push(await checkedArtifact(ports, source));
  }
  const { runPresentation } = await import('@/officeTasks/runPresentation');
  const deck = await runPresentation(ports.taskId, node.title, items, signal);
  signal.throwIfAborted();
  ports.decks.set(node.id, deck);
  return deck;
}

async function exportSource(ports: FilePorts, source: WorkflowNode, format: WorkflowFileFormat, title: string, signal: AbortSignal) {
  if (source.kind === 'build_presentation') {
    const deck = await assemble(ports, source, signal);
    const { exportDesignedPptx } = await import('@/officeTasks/pptxDesign');
    return { bytes: await exportDesignedPptx(deck), pages: deck.slides.length };
  }
  if (source.kind === 'input_image') {
    const original = await checkedInputImage(ports.input, source.id, ports.results.get(source.id));
    const { image } = await (await import('@/officeTasks/workflowPicture')).workflowPicture(original, signal, true);
    return { bytes: decodeBase64(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1)) };
  }
  if (source.kind === 'input_table' || source.kind === 'inspect_csv') {
    const raw = ports.results.get(source.id);
    if (source.kind === 'input_table') {
      const file = ports.input?.files?.find(f => f.nodeId === source.id);
      if (file?.kind !== 'input_table' || file.content !== raw) throw new Error('表格输入与原始成果不一致。');
    }
    const csv = sourceCsv(raw ?? '', '', true);
    return { bytes: await (await import('@/officeTasks/xlsx')).exportCsvXlsx(csv, title) };
  }
  const { content, name } = await checkedArtifact(ports, source);
  signal.throwIfAborted();
  switch (format) {
    case 'png': {
      const { chartSvgToPng } = await import('@/officeTasks/chartImage');
      const image = await chartSvgToPng(content, name, signal);
      return { bytes: decodeBase64(image.dataUrl.slice(image.dataUrl.indexOf(',') + 1)) };
    }
    case 'svg': return { bytes: new TextEncoder().encode(content) };
    case 'xlsx': return { bytes: await (await import('@/officeTasks/xlsx')).exportMarkdownTableXlsx(content, title) };
    case 'xls': return { bytes: await (await import('@/officeTasks/xls')).exportMarkdownTableXls(content, title) };
    case 'docx': return (await import('@/officeTasks/docxClient')).exportDocx(content, title, signal);
    case 'pptx': return (await import('@/officeTasks/pptx')).exportMarkdownPptx(content, title);
  }
}

/** No implicit writes. The checkpoint stores the recipe via graph edges and
 * verified upstream outputs, not another copy of the binary in the vault. */
export async function renderFilePort(ports: FilePorts, node: WorkflowNode, signal: AbortSignal) {
  signal.throwIfAborted();
  if (node.kind === 'build_presentation') {
    const deck = await assemble(ports, node, signal);
    return { deck, result: JSON.stringify({ kind: 'presentation', title: deck.title, pages: deck.slides.length }) };
  }
  if (node.kind !== 'export_file' || !node.exportFormat) throw new Error('请选择导出文件步骤。');
  const [source] = fileInputs(ports.graph, node.id), format = node.exportFormat;
  const name = (node.title.replace(/[<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '') || '成果') + '.' + format;
  const data = await exportSource(ports, source, format, node.title, signal);
  signal.throwIfAborted();
  const bytes = data.bytes instanceof Uint8Array ? data.bytes : new Uint8Array(data.bytes);
  if (!bytes.byteLength || format === 'xls' && (bytes[0] !== 0xd0 || bytes[1] !== 0xcf)) throw new Error('导出文件为空或格式错误。');
  if (format === 'docx' || format === 'xlsx' || format === 'pptx') {
    const zip = await (await import('jszip')).default.loadAsync(bytes);
    const part = format === 'docx' ? 'word/document.xml' : format === 'xlsx' ? 'xl/worksheets/sheet1.xml' : 'ppt/presentation.xml';
    if (!zip.file('[Content_Types].xml') || !zip.file(part)) throw new Error('导出的办公文件结构不完整。');
    if (format === 'pptx') {
      const pages = 'pages' in data && typeof data.pages === 'number' ? data.pages : 1;
      for (let i = 1; i <= pages; i++) if (!zip.file('ppt/slides/slide' + i + '.xml')) throw new Error('演示文稿缺少第 ' + i + ' 页。');
    }
  }
  signal.throwIfAborted();
  return { file: { bytes, name, mime: fileMime[format] }, result: JSON.stringify({ kind: 'file', name, bytes: bytes.byteLength }),
    warnings: 'warnings' in data ? data.warnings : undefined };
}

/** Rebuild locally, using only the exact outputs of this run. Never dispatch
 * the model, MCP, trigger or function runner from a download action. */
export async function reopenFilePort(task: TaskRun, stepId: string, steps: ToolRun[], artifacts: WorkArtifact[], signal: AbortSignal) {
  const graph = validateWorkflow(task.workflow?.definition);
  const ports: FilePorts = { graph, input: task.workflow?.input, taskId: task.id, results: new Map(), artifacts: new Map(), decks: new Map() };
  const own = steps.filter(s => s.taskId === task.id && task.toolRunIds.includes(s.id) && s.workflowNodeId && !s.callId
    && s.status === 'succeeded' && (!s.finishReason || s.finishReason === 'stop'));
  const selected = own.find(s => s.id === stepId);
  const node = graph.nodes.find(n => n.id === selected?.workflowNodeId);
  if (!selected || !node || selected.tool !== 'workflow.' + node.kind || selected.result === WORKFLOW_SKIPPED_RESULT) throw new Error('该交付步骤未完成。');
  for (const step of own) {
    if (step.result) ports.results.set(step.workflowNodeId!, step.result);
    const item = artifacts.find(a => a.taskId === task.id && a.id === step.outputArtifactId && task.artifactIds.includes(a.id));
    if (item && item.sha256 === step.outputSha256) ports.artifacts.set(step.workflowNodeId!, item);
  }
  return renderFilePort(ports, node, signal);
}
