import { newWorkflow, validateWorkflow, type WorkflowDefinition, type WorkflowNode } from './definition';
import { workflowHasLocalMcp } from '@/agents/capabilities';

const FORMAT = 'geiit-workflow-definition';
export const WORKFLOW_VERSION = 4;
export const MAX_WORKFLOW_FILE_BYTES = 512 * 1024;

function assertRecord(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !keys.includes(key))) throw new Error('工作流文件结构无效或包含未知字段。');
}

export function exportWorkflowDefinition(value: WorkflowDefinition): string {
  const workflow = validateWorkflow(value);
  if (workflowHasLocalMcp(workflow)) throw new Error('包含本机 MCP 的工作流不能导出；请移除本机连接以避免泄露配置。');
  const portable = {
    name: workflow.name,
    nodes: workflow.nodes.map(({ profileId: _profileId, ...node }) => {
      clearReviews(node);
      return node;
    }),
    edges: workflow.edges,
  };
  const result = JSON.stringify({ format: FORMAT, version: WORKFLOW_VERSION, exportedAt: new Date().toISOString(), workflow: portable });
  if (new TextEncoder().encode(result).byteLength > MAX_WORKFLOW_FILE_BYTES) throw new Error('工作流定义文件不能超过 512 KiB。');
  return result;
}

function clearReviews(node: WorkflowNode) {
  if (node.fn) node.fn.reviewed = false;
  if (node.capability?.fn) node.capability.fn.reviewed = false;
  for (const resource of node.agent?.capabilities ?? []) if (resource.fn) resource.fn.reviewed = false;
}

export function importWorkflowDefinition(text: string): WorkflowDefinition {
  return readWorkflowFile(text).definition;
}

export function readWorkflowFile(text: string): { definition: WorkflowDefinition; version: number } {
  if (new TextEncoder().encode(text).byteLength > MAX_WORKFLOW_FILE_BYTES) throw new Error('工作流定义文件不能超过 512 KiB。');
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('工作流文件不是有效 JSON。'); }
  assertRecord(value, ['format', 'version', 'exportedAt', 'workflow']);
  if (value.format !== FORMAT || ![1, 2, 3, WORKFLOW_VERSION].includes(value.version as number) || typeof value.exportedAt !== 'string' || !Number.isFinite(Date.parse(value.exportedAt))) {
    throw new Error('不支持此工作流文件格式或版本。可读取 v1–v' + WORKFLOW_VERSION + '，请用兼容版本重新导出。');
  }
  assertRecord(value.workflow, ['name', 'nodes', 'edges']);
  if (!Array.isArray(value.workflow.nodes) || !Array.isArray(value.workflow.edges)) throw new Error('工作流步骤或连线格式无效。');
  const nodes = value.workflow.nodes.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('步骤 ' + (index + 1) + '：定义格式无效。');
    const node = raw as WorkflowNode;
    delete node.profileId;
    try {
      if (workflowHasLocalMcp({ nodes: [node] })) throw new Error('本机 MCP 不可随模板导入，请在原设备替换为已审批的远程能力。');
      clearReviews(node);
    } catch (error) {
      throw new Error('步骤 ' + (index + 1) + '：' + (error instanceof TypeError ? '能力定义格式无效。' : (error as Error).message));
    }
    return node;
  });
  // Validate all references before remapping: missing fields must never turn into new, valid IDs.
  const definition = validateWorkflow({ ...newWorkflow(), ...value.workflow, nodes });
  const ids = new Map(definition.nodes.map(node => [node.id, crypto.randomUUID()]));
  for (const node of definition.nodes) {
    node.id = ids.get(node.id)!;
    if (node.tablePort) node.tablePort.nodeId = ids.get(node.tablePort.nodeId)!;
    for (const binding of Object.values(node.bindings ?? {})) {
      if (binding.source === 'step') binding.nodeId = ids.get(binding.nodeId!)!;
    }
  }
  for (const edge of definition.edges) {
    edge.from = ids.get(edge.from)!;
    edge.to = ids.get(edge.to)!;
  }
  return { definition, version: value.version as number };
}
