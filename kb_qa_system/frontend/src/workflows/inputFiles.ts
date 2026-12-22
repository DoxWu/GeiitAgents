import { sha256Text } from '@/officeTasks/document';
import type { WorkImage } from '@/types/workbench';
import { MAX_VAULT_IMAGE_BYTES, readWorkImages, validateGeneratedWorkImage } from '@/services/workbenchImages';
import type { WorkflowDefinition, WorkflowInput, WorkflowNode } from './definition';

export type InputFileKind = 'input_image' | 'input_document' | 'input_table';
export type WorkflowFile = { nodeId: string; kind: 'input_image'; image: WorkImage }
  | { nodeId: string; kind: 'input_document' | 'input_table'; name: string; content: string };
export const isFileNode = <T extends Pick<WorkflowNode, 'kind'>>(node: T): node is T & { kind: InputFileKind } =>
  node.kind === 'input_image' || node.kind === 'input_document' || node.kind === 'input_table';
export const fileName = (file: WorkflowFile) => file.kind === 'input_image' ? file.image.name : file.name;
export const inputImages = (input: WorkflowInput) => input.files?.flatMap(file => file.kind === 'input_image' ? [file.image] : []) ?? [];

/** Inputs are private run data, never embedded in the portable workflow. */
export function validateInputFiles(value: unknown): WorkflowFile[] {
  if (!Array.isArray(value) || value.length > 12) throw new Error('工作流输入文件列表无效。');
  const seen = new Set<string>();
  let bytes = 0;
  return value.map((file: WorkflowFile) => {
    if (!file || !isFileNode(file) || typeof file.nodeId !== 'string' || !file.nodeId.trim() || file.nodeId.length > 200 || seen.has(file.nodeId)) {
      throw new Error('输入文件引用了重复或无效的步骤。');
    }
    seen.add(file.nodeId);
    const image = file.kind === 'input_image';
    const allowed = image ? ['nodeId', 'kind', 'image'] : ['nodeId', 'kind', 'name', 'content'];
    if (Object.keys(file).some(key => !allowed.includes(key))) throw new Error('工作流输入文件字段无效。');
    if (file.kind === 'input_image') {
      validateGeneratedWorkImage(file.image);
      if (Object.keys(file.image).some(key => !['name', 'mimeType', 'bytes', 'dataUrl'].includes(key))) throw new Error('图片字段无效。');
      bytes += file.image.bytes;
      if (bytes > MAX_VAULT_IMAGE_BYTES) throw new Error('工作流图片总量超过 128 MiB。');
    } else if (typeof file.content !== 'string' || !file.content.trim() || file.content.includes('\0') || file.content.length > (file.kind === 'input_table' ? 100000 : 50000)) {
      throw new Error(file.kind === 'input_table' ? '表格需要非空 CSV，最多 100000 字符。' : '文档需要非空正文，最多 50000 字符。');
    }
    const name = fileName(file);
    if (typeof name !== 'string' || !name.trim() || name.length > 255 || /[\r\n\0]/.test(name)) throw new Error('输入文件名称无效。');
    return file.kind === 'input_image' ? { ...file, image: { ...file.image } } : { ...file };
  });
}

// Compare image strings in place. Serializing two whole snapshots can allocate
// hundreds of MiB just to check that a continuation has the same inputs.
export function sameWorkflowInput(a: WorkflowInput, b: WorkflowInput) {
  const left = a.files ?? [], right = b.files ?? [];
  return a.reference === b.reference && a.csv === b.csv && a.triggerNodeId === b.triggerNodeId && left.length === right.length
    && left.every(file => {
      const other = right.find(item => item.nodeId === file.nodeId);
      if (!other || file.kind !== other.kind || fileName(file) !== fileName(other)) return false;
      if (file.kind === 'input_image') return other.kind === 'input_image' && file.image.dataUrl === other.image.dataUrl
        && file.image.mimeType === other.image.mimeType && file.image.bytes === other.image.bytes;
      return other.kind !== 'input_image' && file.content === other.content;
    });
}

export function checkFileBindings(graph: WorkflowDefinition, input: WorkflowInput) {
  const files = input.files ?? [];
  const missing = graph.nodes.filter(isFileNode).filter(n => !files.some(f => f.nodeId === n.id && f.kind === n.kind));
  if (missing.length) throw new Error('请先为以下步骤选择匹配的输入文件：' + missing.map(n => n.title).join('、'));
  if (files.length !== graph.nodes.filter(isFileNode).length) throw new Error('输入中包含不属于当前流程的文件，请重新选择。');
}

export const acceptFiles = { input_image: 'image/png,image/jpeg,image/webp', input_document: '.docx,.pptx,.pdf,.md,.txt', input_table: '.csv,.xlsx' };
export async function readWorkflowFile(nodeId: string, kind: InputFileKind, source: File): Promise<{ file: WorkflowFile; notice: string }> {
  if (kind === 'input_image') {
    const [image] = await readWorkImages([source], true);
    return { file: { nodeId, kind, image }, notice: '' };
  }
  const name = source.name, suffix = name.slice(name.lastIndexOf('.')).toLowerCase();
  const limits: Record<string, number> = { '.txt': 200000, '.md': 200000, '.csv': 400000, '.xlsx': 2000000, '.docx': 2000000, '.pptx': 5000000, '.pdf': 10000000 };
  if (!acceptFiles[kind].split(',').includes(suffix)) throw new Error('请选择 ' + acceptFiles[kind] + ' 文件。');
  if (!source.size || source.size > limits[suffix]) throw new Error('文件不能为空，且不能超过 ' + limits[suffix] / 1000 + ' KB。');
  const bytes = await source.arrayBuffer();
  let content: string, notice = '';
  if (suffix === '.xlsx') {
    const result = await (await import('@/officeTasks/xlsx')).parseFirstXlsxSheet(bytes);
    content = result.csv; notice = '工作表：' + result.sheetName;
  } else if (['.docx', '.pptx', '.pdf'].includes(suffix)) {
    const result = suffix === '.docx' ? await (await import('@/officeTasks/docxImport')).importDocxReference(bytes)
      : suffix === '.pptx' ? await (await import('@/officeTasks/pptxImport')).importPptxReference(bytes)
      : await (await import('@/officeTasks/pdfImport')).importPdfReference(bytes);
    content = result.markdown; notice = result.warnings.join(' ');
  } else {
    try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('请将文件另存为 UTF-8 后再导入。'); }
  }
  if (kind === 'input_table') (await import('@/officeTasks/chart')).parseChartCsv(content);
  return { file: validateInputFiles([{ nodeId, kind, name, content }])[0], notice };
}

export async function imageReceipt(image: WorkImage) {
  return JSON.stringify({ kind: 'image', name: image.name, mimeType: image.mimeType, bytes: image.bytes, sha256: await sha256Text(image.dataUrl) });
}

export async function checkedInputImage(input: WorkflowInput | undefined, nodeId: string, receipt?: string) {
  const file = input?.files?.find(item => item.nodeId === nodeId);
  if (!file || file.kind !== 'input_image' || !receipt || receipt !== await imageReceipt(file.image)) {
    throw new Error('图片输入缺失或与该步骤的原始记录不一致，请重新核对。');
  }
  return file.image;
}
