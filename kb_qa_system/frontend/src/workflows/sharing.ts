import { hasLocalMcp, validateCapability, type CapabilityResource } from '@/agents/capabilities';
import { matchingCapability, type SharedCapability } from '@/api/capabilities';
import { validateWorkflow, type WorkflowDefinition, type WorkflowNode } from './definition';

export interface Dependency {
  nodeId: string;
  slot: number; // -1 for a function node; otherwise index in the agent snapshot
  resource: CapabilityResource;
}

export function dependencies(node: WorkflowNode): Dependency[] {
  return node.capability
    ? [{ nodeId: node.id, slot: -1, resource: node.capability }]
    : (node.agent?.capabilities ?? []).map((resource, slot) => ({ nodeId: node.id, slot, resource }));
}

export function sharedIds(graph: WorkflowDefinition): string[] {
  return [...new Set(graph.nodes.flatMap(dependencies).flatMap(({ resource }) =>
    resource.sharedId && !hasLocalMcp(resource) ? [resource.sharedId] : []))].sort();
}

export function dependencyIssue(
  resource: CapabilityResource, published: SharedCapability[] | null, organizationId: number | null, sharing: boolean,
): string | undefined {
  if (hasLocalMcp(resource)) return sharing ? '本机 MCP 仅在此设备可用，请替换为已审批的远程 MCP。' : undefined;
  if (!resource.sharedId) {
    return sharing || resource.kind === 'mcp'
      ? '未绑定已发布版本。请先在能力仓库发布并通过审批，或在此替换。'
      : undefined;
  }
  if (!published) return '尚未核对共享版本。';
  const current = published.find(item => item.id === resource.sharedId);
  if (!current || current.status !== 'published') return '不可用：未审批、已停用或当前账号无权访问。';
  if (organizationId && current.organizationId !== null && current.organizationId !== organizationId) {
    return '属于其他组织，请改用本组织或全站已发布的版本。';
  }
  try {
    if (!matchingCapability(resource, current)) {
      return resource.version === current.resource.version
        ? '同一版本的内容或契约已变化，请核对后重新绑定。'
        : '版本不一致：仓库为 v' + current.resource.version + '，请核对后重新绑定。';
    }
  } catch {
    return '仓库版本格式不兼容，请换用其他能力。';
  }
}

function contract(resource: CapabilityResource, direction: 'inputFields' | 'outputFields') {
  const fields = resource.kind === 'tool' ? resource.fn?.[direction] : resource[direction];
  return (fields ?? []).map(field => field.key + ':' + field.type + (field.required ? '!' : '?')).sort().join(', ');
}

export function replacementIssue(
  graph: WorkflowDefinition, source: Dependency, item: SharedCapability, organizationId: number | null,
) {
  const node = graph.nodes.find(candidate => candidate.id === source.nodeId);
  const original = node && dependencies(node).find(d => d.slot === source.slot)?.resource;
  if (!node || !original || original.id !== source.resource.id) return '步骤已变化，请重新选择。';
  if (item.status !== 'published') return '尚未通过审批。';
  if (organizationId && item.organizationId !== null && item.organizationId !== organizationId) return '不在目标组织共享范围。';
  const resource = item.resource;
  if (original.kind !== resource.kind || hasLocalMcp(resource)) return '请选择同类共享能力。';
  if (dependencies(node).some(d => d.slot !== source.slot && d.resource.id === resource.id)) return '同一节点已使用此能力。';
  for (const field of ['inputFields', 'outputFields'] as const) {
    if (contract(original, field) !== contract(resource, field)) {
      return (field === 'inputFields' ? '输入' : '输出') + '字段不同（名称、类型或必填性）。请在步骤配置中重新绑定并检查连线。';
    }
  }
}

export function replaceDependency(
  graph: WorkflowDefinition, source: Dependency, item: SharedCapability, organizationId: number | null,
): WorkflowDefinition {
  const issue = replacementIssue(graph, source, item, organizationId);
  if (issue) throw new Error(issue);
  const target = structuredClone(graph);
  const node = target.nodes.find(candidate => candidate.id === source.nodeId)!;
  const next = validateCapability({ ...item.resource, sharedId: item.id });
  if (next.fn) next.fn.reviewed = false;
  if (source.slot === -1) {
    node.capability = next;
    node.fn = structuredClone(next.fn!);
  } else {
    node.agent!.capabilities![source.slot] = next;
    // The modified agent is an independent embedded copy.
    delete node.agent!.sharedId;
  }
  return validateWorkflow(target);
}

export function reviewRequired(node: WorkflowNode): boolean {
  return Boolean(node.fn && !node.fn.reviewed || node.agent?.capabilities?.some(resource => resource.fn && !resource.fn.reviewed));
}

export function workflowCompatibility(
  graph: WorkflowDefinition, verified: SharedCapability[] | null, organizationId: number | null, sharing: boolean,
) {
  return graph.nodes.map(node => ({
    node,
    resources: dependencies(node).map(dep => ({
      ...dep, issue: dependencyIssue(dep.resource, verified, organizationId, sharing),
    })),
  }));
}
