import { isBranchNode, isWorkflowModelNode, maxWorkflowModelRequests, workflowOrder, type WorkflowDefinition, type WorkflowNode } from './definition';
import { isFileNode } from './inputFiles';

export const WORKFLOW_SKIPPED_RESULT = '__geiit_workflow_skipped__';
type Edge = WorkflowDefinition['edges'][number];
export function entryPoint(graph: WorkflowDefinition, selected?: string) {
  return selected ?? graph.nodes.find(n => n.kind === 'trigger' && n.trigger?.kind === 'manual')?.id
    ?? graph.nodes.find(n => n.kind === 'trigger')?.id;
}

/** A file supplies data, not a way around a closed branch. The presentation
 * assembler intentionally accepts any subset of the configured pages. */
export function stepEnabled(graph: WorkflowDefinition, node: WorkflowNode, entry: string | undefined, incoming: Edge[], enabled: Edge[]) {
  if (node.kind === 'trigger') return node.id === entry;
  if (!incoming.length) return !entry;
  if (node.kind === 'build_presentation') return enabled.length > 0;
  const files = incoming.filter(edge => graph.nodes.some(source => source.id === edge.from && isFileNode(source)));
  if (files.some(edge => !enabled.includes(edge))) return false;
  if (incoming.some(edge => edge.when !== undefined)) return enabled.some(edge => edge.when !== undefined);
  return files.length === incoming.length || enabled.some(edge => !files.includes(edge));
}

/** Bounded by the 12-node graph. Enumerate outcomes without evaluating
 * functions, sending requests or counting mutually exclusive paths twice. */
export function executionPlan(graph: WorkflowDefinition, selected?: string) {
  if (graph.nodes.length > 12) throw new Error('工作流超过 12 个步骤。');
  const order = workflowOrder(graph), entry = entryPoint(graph, selected);
  const rows = order.map(node => ({ node, visits: 0, requests: maxWorkflowModelRequests([node]),
    incoming: graph.edges.filter(e => e.to === node.id) }));
  let minimum = Infinity, maximum = 0, paths = 0;
  const visited = new Map<string, 'true' | 'false' | 'done'>();
  function visit(index: number, low: number, high: number) {
    if (index === rows.length) {
      paths++; minimum = Math.min(minimum, low); maximum = Math.max(maximum, high);
      for (const row of rows) if (visited.has(row.node.id)) row.visits++;
      return;
    }
    const { node, requests, incoming } = rows[index];
    const enabled = incoming.filter(edge => visited.has(edge.from) && (!edge.when || visited.get(edge.from) === edge.when));
    if (!stepEnabled(graph, node, entry, incoming, enabled)) return visit(index + 1, low, high);
    const next = low + Number(isWorkflowModelNode(node));
    if (isBranchNode(node)) {
      visited.set(node.id, 'true'); visit(index + 1, next, high + requests);
      visited.set(node.id, 'false'); visit(index + 1, next, high + requests);
    } else {
      visited.set(node.id, 'done'); visit(index + 1, next, high + requests);
    }
    visited.delete(node.id);
  }
  visit(0, 0, 0);
  return { minimum, maximum, paths, rows };
}
