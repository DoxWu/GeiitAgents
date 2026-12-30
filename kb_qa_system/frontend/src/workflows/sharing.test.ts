import { expect, it, vi } from 'vitest';
import { newAgent } from '@/agents/definition';
import type { CapabilityResource } from '@/agents/capabilities';
import { apiClient } from '@/api/client';
import { matchingCapability, resolveCapabilities, verifyCapability, type SharedCapability } from '@/api/capabilities';
import { newWorkflow, newWorkflowNode, validateWorkflow } from './definition';
import { newFunction } from './functions';
import { exportWorkflowDefinition, readWorkflowFile } from './portable';
import { dependencies, dependencyIssue, replaceDependency, replacementIssue, reviewRequired, sharedIds } from './sharing';

function shared(organizationId: number | null = 5): SharedCapability {
  return { id: crypto.randomUUID(), ownerId: 8, organizationId, status: 'published',
    resource: { kind: 'tool', id: crypto.randomUUID(), name: '数据处理', version: 2, content: '', description: '',
      fn: { ...newFunction(), reviewed: true } } };
}

function workflow() {
  const item = shared();
  const resource = { ...item.resource, sharedId: item.id };
  const one = newWorkflowNode('function', 0);
  one.fn = structuredClone(resource.fn);
  one.capability = resource;
  one.bindings = { context: { source: 'reference', value: '' } };
  const two = newWorkflowNode('agent', 1);
  two.agent = { ...newAgent(), sharedId: crypto.randomUUID(), instructions: '归纳', capabilities: [structuredClone(resource)] };
  two.profileId = 'private-route';
  two.bindings = { context: { source: 'step', value: '', nodeId: one.id, field: 'result' } };
  const chart = newWorkflowNode('render_chart', 2);
  chart.tablePort = { nodeId: two.id, path: 'result' };
  const graph = validateWorkflow({ ...newWorkflow(), nodes: [one, two, chart], revision: 3,
    edges: [{ from: one.id, to: two.id }, { from: two.id, to: chart.id }] });
  return { graph, item, resource };
}

it.each([33, 66])('round trips all %i links in a large workflow', count => {
  const nodes = Array.from({ length: 12 }, (_, i) => newWorkflowNode('create_document', i));
  const edges = nodes.flatMap((n, i) => nodes.slice(i + 1).map(m => ({ from: n.id, to: m.id }))).slice(0, count);
  const { definition } = readWorkflowFile(exportWorkflowDefinition({ ...newWorkflow(), nodes, edges }));
  expect(definition.nodes).toHaveLength(12);
  expect(definition.edges).toHaveLength(count);
  expect(definition.edges.at(-1)?.to).toBe(definition.nodes[nodes.findIndex(n => n.id === edges.at(-1)!.to)].id);
});

it.each([1, 2, 3, 4])('does not inherit model connections or code authorization from a v%i file', version => {
  const { graph } = workflow();
  const json = exportWorkflowDefinition(graph);
  expect(json).not.toContain('private-route');
  expect(json).not.toContain('"reviewed":true');
  const raw = JSON.parse(json);
  raw.version = version;
  raw.workflow.nodes = graph.nodes;
  const imported = readWorkflowFile(JSON.stringify(raw));
  expect(imported.version).toBe(version);
  const [one, two, chart] = imported.definition.nodes;
  expect(one.fn?.reviewed).toBe(false);
  expect(one.capability?.fn?.reviewed).toBe(false);
  expect(two.agent?.capabilities?.[0].fn?.reviewed).toBe(false);
  expect(two.profileId).toBeUndefined();
  expect(two.bindings?.context.nodeId).toBe(one.id);
  expect(chart.tablePort?.nodeId).toBe(two.id);
  expect(one.id).not.toBe(graph.nodes[0].id);
  expect(graph.nodes[0].fn?.reviewed).toBe(true);
  expect(graph.nodes[1].agent?.capabilities?.[0].fn?.reviewed).toBe(true);
});

it('replaces one binding without changing sibling snapshots, mappings or the source revision', () => {
  const { graph, item, resource } = workflow();
  const replacement = shared(null);
  replacement.resource.fn!.code = 'return { result: "new" };';
  const direct = dependencies(graph.nodes[0])[0];
  const copy = replaceDependency(graph, direct, replacement, 5);
  expect(copy.nodes[0].fn).toEqual({ ...replacement.resource.fn, reviewed: false });
  expect(copy.nodes[0].capability?.sharedId).toBe(replacement.id);
  expect(copy.nodes[1]).toEqual(graph.nodes[1]);
  const repaired = replaceDependency(copy, dependencies(copy.nodes[1])[0], replacement, 5);
  expect(repaired.nodes[1].agent?.sharedId).toBeUndefined();
  expect(repaired.nodes[1].bindings).toEqual(graph.nodes[1].bindings);
  expect(repaired.edges).toEqual(graph.edges);
  expect(repaired.nodes.filter(reviewRequired)).toHaveLength(2);
  expect(repaired.revision).toEqual(3);
  expect(sharedIds(repaired)).toEqual([replacement.id]);
  expect(sharedIds(graph)).toEqual([item.id]);
  expect(graph.nodes[0].capability).toEqual(resource);
  expect(graph.nodes[1].agent?.sharedId).toBeTruthy();
  expect(replacement.resource.fn?.reviewed).toBe(true);
});

it('requires compatible inputs and outputs and the target scope for every replacement', () => {
  const { graph, resource, item } = workflow();
  const dep = dependencies(graph.nodes[0])[0];
  expect(replacementIssue(graph, dep, shared(6), 5)).toContain('目标组织');
  expect(replacementIssue(graph, dep, { ...item, status: 'pending' }, 5)).toContain('审批');
  const next = shared();
  next.resource.fn!.inputFields[0].type = 'number';
  expect(() => replaceDependency(graph, dep, next, 5)).toThrow('输入字段');
  next.resource.fn!.inputFields[0].type = 'string';
  next.resource.fn!.outputFields[0].required = false;
  expect(replacementIssue(graph, dep, next, null)).toContain('输出字段');
  expect(dependencyIssue(resource, [], 5, true)).toContain('不可用');
  expect(dependencyIssue(resource, [item], 6, true)).toContain('其他组织');
  expect(dependencyIssue({ ...resource, version: 1 }, [item], null, false)).toContain('版本不一致');
  expect(dependencyIssue({ ...resource, name: '更名' }, [item], null, false)).toContain('内容');
  expect(dependencyIssue(item.resource, [item], null, false)).toBeUndefined();
  expect(dependencyIssue(item.resource, [item], 5, true)).toContain('未绑定');
  expect(dependencyIssue(resource, [item], 5, true)).toBeUndefined();
});

it('only looks up shared ids, never stdio settings, and accepts an implicit HTTPS transport', async () => {
  const { graph, item } = workflow();
  const remote: CapabilityResource = { kind: 'mcp', toolName: 'convert', name: '转换', description: '', content: '', version: 1,
    id: crypto.randomUUID(), endpoint: 'https://example.test/mcp', inputFields: newFunction().inputFields, outputFields: newFunction().outputFields };
  const mcp = { ...shared(), resource: remote };
  expect(matchingCapability({ ...remote, sharedId: mcp.id, transport: 'https' }, mcp)).toBe(true);
  expect(matchingCapability({ ...remote, sharedId: mcp.id, toolName: 'other' }, mcp)).toBe(false);
  await expect(verifyCapability(remote, new AbortController().signal)).rejects.toThrow('须先发布');
  const local: CapabilityResource = { ...remote, endpoint: undefined, transport: 'stdio',
    localPackage: { ecosystem: 'npm', id: crypto.randomUUID(), name: 'mock-tool', version: '1.2.3', entryPoints: ['test'] },
    localConnectionId: crypto.randomUUID(), localInputMode: 'fields', localEntryPoint: 'test', localArgs: [],
    localEnv: { EXAMPLE_VAR: 'local-setting' } };
  graph.nodes[1].agent!.capabilities!.push(local);
  const spy = vi.spyOn(apiClient, 'post').mockResolvedValueOnce([item]);
  try {
    const signal = new AbortController().signal;
    await resolveCapabilities(sharedIds(graph), signal);
    expect(spy).toHaveBeenCalledWith('/capabilities/resolve', { ids: [item.id] }, { signal, cache: 'no-store' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(() => exportWorkflowDefinition(graph)).toThrow('本机 MCP');
    const replaced = replaceDependency(graph, dependencies(graph.nodes[1])[1], mcp, 5);
    expect(exportWorkflowDefinition(replaced)).not.toContain('local-setting');
    const file = JSON.parse(exportWorkflowDefinition(replaced));
    file.workflow.nodes = graph.nodes;
    expect(() => readWorkflowFile(JSON.stringify(file))).toThrow('步骤 2：本机 MCP');
  } finally { spy.mockRestore(); }
});

it('identifies incompatible formats and points at the damaged step before remapping', () => {
  const { graph } = workflow();
  const raw = JSON.parse(exportWorkflowDefinition(graph));
  raw.version = 8;
  expect(() => readWorkflowFile(JSON.stringify(raw))).toThrow('v1–v4');
  raw.version = 4;
  raw.workflow.nodes[1].bindings.context = null;
  expect(() => readWorkflowFile(JSON.stringify(raw))).toThrow('步骤 2');
  raw.workflow.nodes[1].kind = 'newer';
  expect(() => readWorkflowFile(JSON.stringify(raw))).toThrow('步骤 2：当前版本不支持');
});
