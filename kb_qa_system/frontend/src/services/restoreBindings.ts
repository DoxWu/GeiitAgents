import { hasLocalMcp, validateCapability, type CapabilityResource } from '@/agents/capabilities';
import type { AgentDefinition } from '@/agents/definition';
import type { VaultData } from '@/types/workbench';
import type { WorkflowDefinition } from '@/workflows/definition';
import { checkSchema, discoverLocalMcp, disconnectLocalMcpSession, listLocalMcpPackages, localMcpConfig, type LocalMcpPackage } from './localMcp';
import { stableJson } from '@/utils/stableJson';

type Sources = Pick<VaultData, 'capabilities' | 'agents' | 'workflows' | 'workflowDraft' | 'taskRuns'>;
type Resource = CapabilityResource;
const inGraph = (graph?: WorkflowDefinition | null) => graph?.nodes.flatMap(n => n.agent?.capabilities ?? []) ?? [];

export function localResources(data: Sources) {
  return [...(data.capabilities ?? []), ...(data.agents ?? []).flatMap(a => a.capabilities ?? []),
    ...(data.workflows ?? []).flatMap(inGraph), ...inGraph(data.workflowDraft),
    ...(data.taskRuns ?? []).flatMap(t => inGraph(t.workflow?.definition))].filter(hasLocalMcp);
}

// Only used on an isolated decrypted candidate, never on an unlocked store.
export function prepareRestoredBindings(data: VaultData) {
  for (const item of localResources(data)) item.localRebindRequired = true;
  for (const schedule of data.workflowSchedules ?? []) {
    if (!schedule.enabled) continue;
    schedule.enabled = false;
    schedule.status = 'paused';
    delete schedule.nextRunAt;
    schedule.lastError = '备份恢复后已暂停，请核对后手动启用。';
  }
}

const key = (item: Resource) => stableJson([item.localConnectionId, item.localPackage!.ecosystem, item.localPackage!.name,
  item.localPackage!.version, item.localEntryPoint]);
const signature = (item: Resource) => stableJson([key(item), item.id, item.toolName, item.localInputMode,
  item.localSchemaHash ?? null, item.inputFields, item.outputFields]);

// Never rewrite past runs. A resumed task can use a reviewed installation only
// for the exact tool ID, connection, package, entry point and input/output schema.
export function boundAgent(agent: AgentDefinition, sources: Sources): AgentDefinition {
  if (!agent.capabilities?.some(r => r.localRebindRequired)) return agent;
  const active = localResources({ ...sources, taskRuns: undefined }).filter(r => !r.localRebindRequired);
  return { ...agent, capabilities: agent.capabilities.map(resource => {
    if (!resource.localRebindRequired) return resource;
    const match = active.find(item => signature(item) === signature(resource));
    if (!match) throw new Error('请先在工作台备份中重新绑定 ' + resource.name + '。');
    return withConnection(resource, match);
  }) };
}

export function bindingGroups(data: Sources) {
  const groups = new Map<string, Resource[]>();
  const live = localResources({ ...data, taskRuns: undefined });
  const ready = new Set(live.filter(item => !item.localRebindRequired).map(signature));
  for (const item of localResources(data)) {
    if (!item.localRebindRequired || !live.includes(item) && ready.has(signature(item))) continue;
    const group = groups.get(key(item)) ?? [];
    if (!group.some(r => signature(r) === signature(item))) group.push(item);
    groups.set(key(item), group);
  }
  return [...groups.values()];
}

export function matchesPackage(resource: Resource, pkg: LocalMcpPackage) {
  const expected = resource.localPackage!;
  return pkg.ecosystem === expected.ecosystem && pkg.name === expected.name && pkg.version === expected.version
    && pkg.entryPoints.includes(resource.localEntryPoint!);
}

function withConnection(item: Resource, connection: Resource) {
  const next = { ...item, localPackage: connection.localPackage, localArgs: connection.localArgs, localEnv: connection.localEnv };
  delete next.localRebindRequired;
  return validateCapability(next);
}

export interface RebindInput { installationId: string; args: string[]; env: Record<string, string> }

export function applyBinding(data: Required<Sources>, group: Resource[], target: Resource) {
  const changed = new Set(group.map(signature));
  const used = new Set<string>();
  const replace = (item: Resource) => {
    if (!item.localRebindRequired || !changed.has(signature(item))) return item;
    used.add(signature(item));
    return withConnection(item, target);
  };
  const agent = (value: AgentDefinition) => value.capabilities?.some(r => r.localRebindRequired)
    ? { ...value, capabilities: value.capabilities.map(replace) } : value;
  const graph = (value: WorkflowDefinition) => ({ ...value, nodes: value.nodes.map(node =>
    node.agent ? { ...node, agent: agent(node.agent) } : node) });
  const capabilities = data.capabilities.map(replace);
  const agents = data.agents.map(agent);
  const workflows = data.workflows.map(graph);
  const workflowDraft = data.workflowDraft && graph(data.workflowDraft);
  // A deleted tool may survive only inside a frozen run. A reviewed copy
  // belongs in the private library; never overwrite an unrelated version.
  for (const item of group) {
    if (used.has(signature(item))) continue;
    if (capabilities.length >= 100 || capabilities.some(other => other.id === item.id)) {
      throw new Error('历史工具与私有仓库版本冲突或仓库已满，请先核对工具记录。');
    }
    capabilities.push(withConnection(item, target));
  }
  return { capabilities, agents, workflows, workflowDraft };
}

export async function verifyBinding(group: Resource[], input: RebindInput, signal: AbortSignal) {
  signal.throwIfAborted();
  const installed = await listLocalMcpPackages();
  const pkg = installed.find(p => p.id === input.installationId && matchesPackage(group[0], p));
  if (!pkg) throw new Error('未找到对应版本与入口，请先安装原包并刷新。');
  const target = withConnection(group[0], { ...group[0], localPackage: pkg, localArgs: input.args, localEnv: input.env });
  const session = crypto.randomUUID();
  try {
    signal.throwIfAborted();
    const tools = await discoverLocalMcp(session, localMcpConfig(target), target.localEnv ?? {}, signal);
    for (const item of group) {
      const matches = tools.filter(tool => tool.name === item.toolName);
      if (matches.length !== 1) throw new Error('未能唯一匹配工具 ' + item.toolName + '，原绑定已保留。');
      await checkSchema(item, matches[0]);
    }
    return target;
  } finally { await disconnectLocalMcpSession(session); }
}
