import type { TaskRun, ToolRun, WorkArtifact } from '@/types/workbench';
import { stableJson } from '@/utils/stableJson';
import { normalizeToolReply, type ToolCall, type ToolReply } from './toolProtocol';

export const OFFICE_LIMITS = { rounds: 6, tools: 8, searches: 3 } as const;
export interface OfficeRound extends ToolReply { results: ToolRun[] }
export interface OfficeCheckpoint {
  rounds: OfficeRound[];
  pending: ToolCall[];
  searches: number;
  executed: number;
  outputs: WorkArtifact[];
  reusable: Map<string, ToolRun>;
  uncertainSearches: Set<string>;
  summary?: string;
}

export function officeCallKey(call: ToolCall) {
  let args: unknown;
  try { args = JSON.parse(call.function.arguments); } catch { return; }
  if (call.function.name === 'search_wikipedia' && typeof (args as {query?: unknown})?.query === 'string') {
    return 'search:' + (args as {query: string}).query.trim();
  }
  try { return call.function.name + ':' + stableJson(args); } catch { return; }
}

const invalid = (): never => { throw new Error('任务记录、工具顺序或原始成果不完整，无法安全续跑。请核对历史或复用输入新建任务。'); };

// Older clients persisted calls as individual tools and recorded only a count
// in place of an empty model response. Require a complete, unambiguous round.
function previousPlan(step: ToolRun, following: ToolRun[]): ToolReply {
  if (step.officeCalls) return normalizeToolReply({ content: step.result ?? null, tool_calls: step.officeCalls });
  const count = /^模型提出 (\d+) 个工具调用。$/.exec(step.result || '');
  if (!count || Number(count[1]) !== following.length) throw new Error('旧版任务未保存完整工具计划，请复用输入新建任务。');
  return normalizeToolReply({ content: null, tool_calls: following.map(tool => ({
    id: tool.callId, type: 'function', function: { name: tool.tool.slice(7), arguments: tool.arguments },
  })) });
}

function checkResult(step: ToolRun, artifacts: Map<string, WorkArtifact>) {
  let result;
  try { result = JSON.parse(step.result!); } catch { return invalid(); }
  if (!result || typeof result.ok !== 'boolean' || result.ok !== (step.status === 'succeeded')) invalid();
  const kind = step.tool === 'office.create_document' ? 'markdown' : step.tool === 'office.render_chart' ? 'svg' : undefined;
  if (!kind || !result.ok) {
    if (step.outputArtifactId || result.artifact_id) invalid();
    return;
  }
  const output = artifacts.get(step.outputArtifactId ?? '');
  if (!output || output.taskId !== step.taskId || output.version !== 1 || output.parentArtifactId || output.kind !== kind
    || result.artifact_id !== output.id || result.kind !== kind || output.sha256 !== step.outputSha256 || result.sha256 !== output.sha256
    || result.name !== output.name || output.name !== step.outputName) return invalid();
  return output;
}

/** Reconstruct only this task's original transcript. Edits and exports belong
 * to the user and must never become model input or be scheduled again. */
export function officeCheckpoint(task: TaskRun, tools: Map<string, ToolRun>, artifacts: Map<string, WorkArtifact>): OfficeCheckpoint {
  if (task.type !== 'office.tools' || !task.officeInput || task.officeInput.title !== task.title
    || task.officeInput.instruction !== task.instruction || new Set(task.toolRunIds).size !== task.toolRunIds.length) invalid();
  const history = task.toolRunIds.map(id => {
    const step = tools.get(id);
    if (!step || step.taskId !== task.id || step.workflowNodeId) return invalid();
    if (step.tool.startsWith('document.') && (step.officeCalls || step.officeReusedFrom || step.searchAttempted !== undefined)) invalid();
    return step;
  }).filter(step => !step.tool.startsWith('document.'));
  const rounds: OfficeRound[] = [], outputs = new Map<string, WorkArtifact>(), seen = new Set<string>();
  const prior = new Map<string, ToolRun>(), uncertainSearches = new Set<string>();
  let currentPlan = false;
  let pending: ToolCall[] = [], searches = 0, executed = 0, summary: string | undefined;
  for (let index = 0; index < history.length; index++) {
    const step = history[index];
    if (summary) invalid();
    if (step.tool === 'model.tools') {
      if (pending.length || step.callId || step.officeReusedFrom || step.searchAttempted !== undefined) invalid();
      if (step.status !== 'succeeded') {
        if (step.officeCalls || step.result !== undefined) invalid();
        continue;
      }
      const following = new Map<string | undefined, ToolRun>();
      for (let n = index + 1; n < history.length && history[n].tool !== 'model.tools'; n++) following.set(history[n].callId, history[n]);
      currentPlan = Boolean(step.officeCalls);
      const reply = previousPlan(step, [...following.values()]);
      if (!reply.tool_calls.length) {
        if (!outputs.size) invalid();
        summary = reply.content!;
        continue;
      }
      pending = [...reply.tool_calls];
      for (const call of pending) { if (seen.has(call.id)) invalid(); seen.add(call.id); }
      rounds.push({ ...reply, results: [] });
      if (seen.size > OFFICE_LIMITS.tools) invalid();
      continue;
    }
    const call = pending[0];
    if (!call || step.officeCalls || step.callId !== call.id || step.tool !== 'office.' + call.function.name
      || step.arguments !== call.function.arguments) invalid();
    const search = call.function.name === 'search_wikipedia';
    if (currentPlan && search && typeof step.searchAttempted !== 'boolean' || !search && step.searchAttempted !== undefined) invalid();
    const key = officeCallKey(call);
    if (search && (step.searchAttempted ?? true)) searches++;
    if (step.result === undefined) {
      if (step.status === 'succeeded' || step.outputArtifactId || step.officeReusedFrom) invalid();
      if (search && step.searchAttempted !== false && key) uncertainSearches.add(key);
      continue;
    }
    if (!['succeeded', 'failed'].includes(step.status)) invalid();
    const output = checkResult(step, artifacts);
    if (search && currentPlan && step.status === 'succeeded' && !step.searchAttempted && !step.officeReusedFrom) invalid();
    if (step.officeReusedFrom) {
      const old = key && prior.get(key);
      if (!old || old.id !== step.officeReusedFrom || old.result !== step.result || step.searchAttempted) invalid();
    } else if (step.status === 'succeeded' && key) prior.set(key, step);
    if (output) {
      if (!task.artifactIds.includes(output.id) || outputs.has(output.id) !== Boolean(step.officeReusedFrom)) invalid();
      outputs.set(output.id, output);
    }
    rounds.at(-1)!.results.push(step); executed++; pending.shift();
  }
  if (task.artifactIds.some(id => {
    const item = artifacts.get(id);
    return !item || item.taskId !== task.id || !item.parentArtifactId && !outputs.has(id);
  })) invalid();
  return { rounds, outputs: [...outputs.values()], pending, executed, searches, reusable: prior, uncertainSearches, summary };
}

export function prepareOfficeResume(task: TaskRun, steps: ToolRun[], artifacts: WorkArtifact[]) {
  if (task.type !== 'office.tools' || !['failed', 'cancelled', 'interrupted'].includes(task.status)) throw new Error('仅失败、已取消或中断的自主任务可以续跑。');
  const resume = officeCheckpoint(task, new Map(steps.map(item => [item.id, item])), new Map(artifacts.map(item => [item.id, item])));
  if (!resume.summary && task.toolRunIds.length >= 300) throw new Error('执行记录已满，请复用输入新建任务。');
  if (resume.executed >= OFFICE_LIMITS.tools && !resume.outputs.length) throw new Error('已用完工具次数且没有成果，请复用输入新建任务。');
  return resume;
}
