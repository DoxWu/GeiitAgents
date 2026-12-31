import { webcrypto } from 'node:crypto';
import { TextDecoder, TextEncoder } from 'node:util';
import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkbenchStore as store, VAULT_STORAGE_KEY, ACCOUNT_MODEL_ID } from '../workbenchStore';
import { useAuthStore } from '../authStore';
import { newWorkflow, newWorkflowNode } from '@/workflows/definition';
import { completeModel, completeAccountModel } from '@/services/workbenchModel';
import { importVaultBackup } from '@/services/vaultBackup';
import { validateVaultBackup } from '@/services/vaultBackupSchema';
import { WORKFLOW_SKIPPED_RESULT } from '@/workflows/runner';

vi.mock('@/services/workbenchModel', async original => ({ ...await original<typeof import('@/services/workbenchModel')>(), completeModel: vi.fn(), completeAccountModel: vi.fn() }));
const profile = { id: 'workflow-model', name: 'fixture', mode: 'local' as const, baseUrl: 'http://127.0.0.1:11434/v1', model: 'fixture-model' };
beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextDecoder', TextDecoder); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('Blob', NodeBlob);
  localStorage.clear(); vi.mocked(completeModel).mockReset(); vi.mocked(completeAccountModel).mockReset();
  useAuthStore.setState({ user: null, isAuthenticated: false }); store.setState({ accountModel: null });
  await store.getState().unlock('1234');
});
afterEach(async () => { await store.getState().lock(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const input = { reference: 'workflow-private-material', csv: 'month,sales\nJan,12' };
async function definition(model = false) {
  const a = newWorkflowNode(model ? 'generate_document' : 'inspect_csv', 0), b = newWorkflowNode('create_document', 1);
  return store.getState().saveWorkflow({ ...newWorkflow(), name: 'workflow-private-name', nodes: [a, b], edges: [{ from: a.id, to: b.id }] });
}
it('saves revisions, freezes runtime snapshots, restores encrypted history and roundtrips backup', async () => {
  const saved = await definition();
  const pending = store.getState().startWorkflow(saved.id, saved.revision, input, '', false);
  await vi.waitFor(() => expect(store.getState().taskRuns).toHaveLength(1));
  const changed = await store.getState().saveWorkflow({ ...saved, name: 'new-version' });
  const originalId = await pending;
  expect(store.getState().taskRuns.find(t => t.id === originalId)?.workflow?.definition).toMatchObject({ revision: 1, name: 'workflow-private-name' });
  await expect(store.getState().startWorkflow(saved.id, 1, input, '', false)).rejects.toThrow('修订已变化');
  const id = await store.getState().startWorkflow(changed.id, changed.revision, input, '', false);
  expect(store.getState().taskRuns.find(t => t.id === id)).toMatchObject({ status: 'succeeded', workflow: { definition: { revision: 2 } } });
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toMatch(/workflow-private|new-version/);
  await store.getState().lock(); expect(store.getState().workflows).toEqual([]); await store.getState().unlock('1234');
  expect(store.getState().workflows[0].revision).toBe(2);
  await expect(store.getState().saveWorkflow(saved)).rejects.toThrow('其他编辑器');
  const backup = await store.getState().exportWorkbenchBackup('5678', false), restored = await importVaultBackup(backup.file, '5678');
  expect(restored.summary.workflows).toBe(1); expect(restored.data.workflows).toEqual(store.getState().workflows);
  expect(restored.data.taskRuns).toEqual(store.getState().taskRuns);
  const malformed = structuredClone(restored.data); malformed.taskRuns![0].workflow!.definition.edges.push({ from: 'missing', to: 'missing' });
  await expect(validateVaultBackup(malformed)).rejects.toThrow();
  await store.getState().removeWorkflow(changed.id, 2); expect(store.getState().taskRuns.find(t => t.id === id)?.workflow?.definition.name).toBe('new-version');
});
it('enforces explicit cloud consent and account permissions before recording a run', async () => {
  const d = await definition(true);
  await store.getState().saveProfile({ ...profile, mode: 'relay', baseUrl: 'https://fixture.example/v1' }, 'fixture-key');
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('明确授权');
  await expect(store.getState().startWorkflow(d.id, d.revision, input, ACCOUNT_MODEL_ID, true)).rejects.toThrow('权限');
  expect(store.getState().taskRuns).toHaveLength(0); expect(completeModel).not.toHaveBeenCalled(); expect(completeAccountModel).not.toHaveBeenCalled();
});

it('runs a local event trigger once and preserves cloud authorization as pending', async () => {
  const localNode = newWorkflowNode('create_document', 0);
  const local = await store.getState().saveWorkflow({ ...newWorkflow(), name: 'todo local event', nodes: [localNode] });
  await store.getState().saveWorkflowSchedule({ id: 'local-event', workflowId: local.id, workflowRevision: local.revision, kind: 'event', eventName: 'todo.completed', input, profileId: '', enabled: true, status: 'enabled', updatedAt: new Date().toISOString() });
  await store.getState().triggerWorkflowEvent('todo.completed');
  expect(store.getState().taskRuns[0]).toMatchObject({ type: 'workflow.run', status: 'succeeded' });
  expect(store.getState().workflowSchedules.find(item => item.id === 'local-event')).toMatchObject({ status: 'enabled', nextRunAt: undefined });
  await store.getState().toggleWorkflowSchedule('local-event', false);
  await store.getState().triggerWorkflowEvent('todo.completed');
  expect(store.getState().taskRuns).toHaveLength(1);

  const modelNode = newWorkflowNode('generate_document', 0); modelNode.profileId = 'event-relay';
  const cloud = await store.getState().saveWorkflow({ ...newWorkflow(), name: 'todo cloud event', nodes: [modelNode] });
  await store.getState().saveProfile({ ...profile, id: 'event-relay', mode: 'relay', baseUrl: 'https://fixture.example/v1' }, 'relay-key');
  await store.getState().saveWorkflowSchedule({ id: 'cloud-event', workflowId: cloud.id, workflowRevision: cloud.revision, kind: 'event', eventName: 'todo.completed', input, profileId: 'event-relay', enabled: true, status: 'enabled', updatedAt: new Date().toISOString() });
  await store.getState().triggerWorkflowEvent('todo.completed');
  expect(store.getState().taskRuns).toHaveLength(1);
  expect(store.getState().workflowSchedules.find(item => item.id === 'cloud-event')).toMatchObject({ status: 'awaiting-authorization', lastError: expect.stringContaining('明确授权') });
});

it('keeps parked file schedules restorable after a revision without allowing stale inputs to run', async () => {
  const node = newWorkflowNode('create_document', 0), doc = newWorkflowNode('input_document', 1);
  const saved = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [node, doc], edges: [{ from: doc.id, to: node.id }] });
  const input = { reference: '', csv: '', files: [{ nodeId: doc.id, kind: 'input_document' as const, name: '原文.md', content: '原附件' }] };
  await store.getState().saveWorkflowSchedule({ id: 'revision-event', workflowId: saved.id, workflowRevision: saved.revision, kind: 'event', eventName: 'todo.completed', input, profileId: '', enabled: true, status: 'enabled', updatedAt: new Date().toISOString() });
  const revised = await store.getState().saveWorkflow({ ...saved, name: 'changed', nodes: [node], edges: [] });
  expect(revised.revision).toBe(2);
  expect(store.getState().workflowSchedules[0]).toMatchObject({ enabled: false, status: 'paused', workflowRevision: 1 });
  const backup = await store.getState().exportWorkbenchBackup('5678', false);
  const restored = await importVaultBackup(backup.file, '5678');
  const parked = restored.data.workflowSchedules![0];
  expect(parked.input).toEqual(input);
  await expect(validateVaultBackup({ ...restored.data, workflowSchedules: [{ ...parked, enabled: true }] })).rejects.toThrow('备份内容无效');
  await expect(store.getState().toggleWorkflowSchedule(parked.id, true)).rejects.toThrow('修订不存在');
  await expect(store.getState().saveWorkflowSchedule({ ...parked, workflowRevision: revised.revision })).rejects.toThrow('不属于当前流程');
  await expect(store.getState().triggerWorkflowEvent('todo.completed')).resolves.toBeUndefined();
  expect(store.getState().taskRuns).toHaveLength(0);
});
it('routes model steps independently and requires consent when any selected route is cloud', async () => {
  const d = await definition(true), second = newWorkflowNode('generate_document', 1);
  second.profileId = 'workflow-relay';
  const saved = await store.getState().saveWorkflow({ ...d, nodes: [...d.nodes, second] });
  await store.getState().saveProfile(profile, 'local-key');
  await store.getState().saveProfile({ ...profile, id: 'workflow-relay', name: 'relay', mode: 'relay', baseUrl: 'https://fixture.example/v1', model: 'relay-model' }, 'relay-key');
  await expect(store.getState().removeProfile('workflow-relay')).rejects.toThrow('已保存或运行中的工作流');
  await expect(store.getState().startWorkflow(saved.id, saved.revision, input, profile.id, false)).rejects.toThrow('明确授权');
  expect(store.getState().taskRuns).toHaveLength(0); expect(completeModel).not.toHaveBeenCalled();
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _chunk, finish) => { finish?.('stop'); return 'done'; });
  const id = await store.getState().startWorkflow(saved.id, saved.revision, input, profile.id, true);
  expect(completeModel).toHaveBeenCalledTimes(2);
  expect(vi.mocked(completeModel).mock.calls.map(call => [call[0].model, call[1]])).toEqual([['fixture-model', 'local-key'], ['relay-model', 'relay-key']]);
  const run = store.getState().taskRuns.find(task => task.id === id)!;
  const routedNode = run.workflow?.definition.nodes.find(node => node.id === second.id);
  expect(routedNode?.profileId).toBe('workflow-relay');
  const backup = await store.getState().exportWorkbenchBackup('5678', true);
  const restored = await importVaultBackup(backup.file, '5678');
  expect(restored.data.taskRuns?.find(task => task.id === id)?.workflow?.definition.nodes.find(node => node.id === second.id)?.profileId).toBe('workflow-relay');
});
it('uses strict incremental model route and saves final reasons without persisting previews', async () => {
  const d = await definition(true); await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, chunk, finish) => { chunk!('stream'); finish!('stop'); return '# result'; });
  const id = await store.getState().startWorkflow(d.id, d.revision, input, profile.id, false);
  expect(completeModel).toHaveBeenCalledTimes(1); expect(store.getState().taskRuns.find(t => t.id === id)?.artifactIds).toHaveLength(2);
  expect(store.getState().generationPreviews).toEqual({});
  const data = (await importVaultBackup((await store.getState().exportWorkbenchBackup('5678', false)).file, '5678')).data;
  expect(data).not.toHaveProperty('generationPreviews'); expect(data.artifacts?.some(a => a.finishReason === 'stop')).toBe(true);
});
it.each(['cancel', 'lock'] as const)('handles %s during a model request without late artifacts or downstream execution', async reason => {
  const d = await definition(true); await store.getState().saveProfile(profile, 'fixture-key');
  let finish!: (value: string) => void;
  vi.mocked(completeModel).mockImplementation((_p, _k, _m, _s, chunk) => new Promise(resolve => { chunk?.('partial'); finish = resolve; }));
  const pending = store.getState().startWorkflow(d.id, d.revision, input, profile.id, false), rejected = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(finish).toBeDefined());
  const id = store.getState().taskRuns[0].id;
  if (reason === 'lock') await store.getState().lock(); else store.getState().cancelTask(id);
  expect(vi.mocked(completeModel).mock.calls[0][3].aborted).toBe(true);
  finish('late'); await rejected;
  if (reason === 'lock') await store.getState().unlock('1234');
  expect(store.getState().artifacts).toHaveLength(0); expect(store.getState().taskRuns[0].status).toBe(reason === 'lock' ? 'interrupted' : 'cancelled');
  expect(store.getState().toolRuns).toHaveLength(1);
});
it('stops on partial model output and keeps its artifact in portable backups', async () => {
  const d = await definition(true); await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _c, finish) => { finish!('length'); return 'partial'; });
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('未报告正常完成');
  expect(store.getState().taskRuns[0].status).toBe('failed'); expect(store.getState().artifacts).toHaveLength(1);
  const backup = await store.getState().exportWorkbenchBackup('5678', false);
  expect((await importVaultBackup(backup.file, '5678')).data.artifacts?.[0].finishReason).toBe('length');
});
it('resumes a failed workflow from saved checkpoints without rerunning completed nodes', async () => {
  const inspect = newWorkflowNode('inspect_csv', 0), generate = newWorkflowNode('generate_document', 1), create = newWorkflowNode('create_document', 2);
  const d = await store.getState().saveWorkflow({ ...newWorkflow(), name: 'resumable', nodes: [inspect, generate, create], edges: [{ from: inspect.id, to: generate.id }, { from: generate.id, to: create.id }] });
  await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockRejectedValueOnce(new Error('temporary model failure'));
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('temporary model failure');
  const failed = store.getState().taskRuns[0];
  expect(failed.status).toBe('failed');
  expect(store.getState().toolRuns.filter(tool => tool.taskId === failed.id && tool.status === 'succeeded')).toHaveLength(1);
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _chunk, finish) => { finish?.('stop'); return '# resumed'; });
  const resumedId = await store.getState().resumeWorkflow(failed.id, undefined, false);
  const resumed = store.getState().taskRuns.find(task => task.id === resumedId)!;
  expect(resumed.resumedFromTaskId).toBe(failed.id);
  expect(resumed.resumeFromNodeId).toBe(generate.id);
  expect(resumed.status).toBe('succeeded');
  expect(vi.mocked(completeModel)).toHaveBeenCalledTimes(2);
  expect(resumed.toolRunIds).toHaveLength(3);
  expect(new Set(resumed.toolRunIds).size).toBe(3);
  expect(store.getState().toolRuns.find(t => t.id === resumed.toolRunIds[0])?.warnings).toContain('已恢复成功检查点，本次未重新执行。');
  expect(resumed.artifactIds.every(id => !failed.artifactIds.includes(id))).toBe(true);
  const restored = await importVaultBackup((await store.getState().exportWorkbenchBackup('5678', false)).file, '5678');
  expect(restored.data.taskRuns?.find(task => task.id === resumedId)?.resumedFromTaskId).toBe(failed.id);
  await expect(store.getState().removeTask(failed.id)).rejects.toThrow('被续跑记录引用');
  await store.getState().removeTask(resumedId);
  await store.getState().removeTask(failed.id);
  expect((await importVaultBackup((await store.getState().exportWorkbenchBackup('5678', false)).file, '5678')).data.taskRuns).toEqual([]);
});
it('resumes a loop from encrypted successful iteration checkpoints without replaying them', async () => {
  const loop = newWorkflowNode('loop', 0); loop.loop = { maxIterations: 3, stopWhen: '[READY]' };
  const d = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [loop] });
  await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockImplementationOnce(async (_p, _k, _m, _s, _chunk, finish) => { finish?.('stop'); return 'first draft'; })
    .mockRejectedValueOnce(new Error('iteration unavailable'));
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('iteration unavailable');
  const failed = store.getState().taskRuns[0];
  const succeeded = store.getState().toolRuns.find(tool => tool.taskId === failed.id && tool.tool === 'workflow.loop-iteration' && tool.status === 'succeeded');
  expect(succeeded?.result).toBe('first draft');
  const backup = await store.getState().exportWorkbenchBackup('5678', false);
  expect((await importVaultBackup(backup.file, '5678')).data.toolRuns?.find(tool => tool.id === succeeded?.id)?.result).toBe('first draft');

  vi.mocked(completeModel).mockImplementation(async (_p, _k, messages, _s, _chunk, finish) => {
    expect(messages[1].content).toContain('first draft'); finish?.('stop'); return 'final [READY]';
  });
  const resumedId = await store.getState().resumeWorkflow(failed.id, undefined, false);
  const resumed = store.getState().taskRuns.find(task => task.id === resumedId)!;
  expect(resumed.status).toBe('succeeded');
  expect(resumed.resumedFromTaskId).toBe(failed.id);
  expect(vi.mocked(completeModel)).toHaveBeenCalledTimes(3);
  expect(store.getState().toolRuns.filter(tool => tool.taskId === resumedId && tool.tool === 'workflow.loop-iteration' && tool.status === 'succeeded')).toHaveLength(2);
  expect(resumed.toolRunIds.map(id => store.getState().toolRuns.find(tool => tool.id === id)?.warnings ?? []).flat())
    .toContain('已恢复成功循环轮次，本次未重新执行。');
});
it('retries a failed continuation after reload using the original snapshot and cloned artifacts', async () => {
  const a = newWorkflowNode('generate_document', 0), b = newWorkflowNode('generate_document', 1);
  const d = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [a, b], edges: [{ from: a.id, to: b.id }] });
  await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockImplementationOnce(async (_p, _k, _m, _s, _c, finish) => { finish?.('stop'); return '# prerequisite'; })
    .mockRejectedValueOnce(new Error('first failure')).mockRejectedValueOnce(new Error('retry failure'));
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('first failure');
  const original = store.getState().taskRuns[0], originalSteps = structuredClone(store.getState().toolRuns);
  await store.getState().saveWorkflow({ ...d, name: 'changed live definition' });
  await expect(store.getState().resumeWorkflow(original.id, b.id, false)).rejects.toThrow('retry failure');
  const retry = store.getState().taskRuns[0];
  expect(retry.workflow).toEqual(original.workflow);
  expect(retry.artifactIds).toHaveLength(1);
  expect(retry.artifactIds[0]).not.toBe(original.artifactIds[0]);
  expect(store.getState().toolRuns.filter(t => t.taskId === original.id)).toEqual(originalSteps);
  await store.getState().removeWorkflow(d.id, 2);
  await store.getState().lock(); await store.getState().unlock('1234');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, messages, _s, _c, finish) => {
    expect(messages[1].content).toContain('# prerequisite'); finish?.('stop'); return '# recovered';
  });
  const finalId = await store.getState().resumeWorkflow(retry.id, b.id, false);
  expect(completeModel).toHaveBeenCalledTimes(4);
  const final = store.getState().taskRuns.find(t => t.id === finalId)!;
  expect(final.toolRunIds).toHaveLength(2); expect(final.artifactIds).toHaveLength(2);
  expect(final.status).toBe('succeeded');
  const data = (await importVaultBackup((await store.getState().exportWorkbenchBackup('5678', false)).file, '5678')).data;
  expect(data.taskRuns?.find(t => t.id === finalId)?.resumedFromTaskId).toBe(retry.id);
  const badNode = structuredClone(data); badNode.taskRuns![0].resumeFromNodeId = 'missing';
  await expect(validateVaultBackup(badNode)).rejects.toThrow();
  const cycle = structuredClone(data); cycle.taskRuns!.find(t => t.id === original.id)!.resumedFromTaskId = finalId;
  await expect(validateVaultBackup(cycle)).rejects.toThrow();
});
it('roundtrips condition skips in an encrypted backup and resumes a failed join after restore', async () => {
  const condition = newWorkflowNode('condition', 0), rejected = newWorkflowNode('generate_document', 1);
  const accepted = newWorkflowNode('create_document', 2), join = newWorkflowNode('generate_document', 3);
  condition.condition = { source: 'reference', operator: 'contains', value: 'workflow' };
  accepted.includeInputs = false; accepted.text = 'ACCEPTED PATH'; rejected.text = 'REJECTED PATH';
  const d = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [condition, rejected, accepted, join], edges: [
    { from: condition.id, to: rejected.id, when: 'false' as const }, { from: condition.id, to: accepted.id, when: 'true' as const },
    { from: rejected.id, to: join.id }, { from: accepted.id, to: join.id },
  ] });
  await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockRejectedValueOnce(new Error('join failure'));
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('join failure');
  const failed = store.getState().taskRuns[0];
  const backup = (await store.getState().exportWorkbenchBackup('5678', true)).file;
  const restored = await importVaultBackup(backup, '5678');
  expect(restored.data.toolRuns?.find(t => t.workflowNodeId === rejected.id)).toMatchObject({ status: 'succeeded', result: WORKFLOW_SKIPPED_RESULT });
  await store.getState().lock();
  await store.getState().prepareWorkbenchRestore(backup, '5678', '1234');
  const restoreId = store.getState().vaultRestorePreview!.id;
  await store.getState().commitWorkbenchRestore(restoreId);
  await store.getState().unlock('1234');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, messages, _s, _c, finish) => {
    expect(messages[1].content).toContain('ACCEPTED PATH'); expect(messages[1].content).not.toContain('REJECTED PATH');
    expect(messages[1].content).not.toContain(WORKFLOW_SKIPPED_RESULT); finish?.('stop'); return '# joined';
  });
  const resumedId = await store.getState().resumeWorkflow(failed.id, undefined, false);
  const resumed = store.getState().taskRuns.find(t => t.id === resumedId)!;
  expect(resumed).toMatchObject({ status: 'succeeded', resumeFromNodeId: join.id });
  expect(resumed.toolRunIds).toHaveLength(4); expect(completeModel).toHaveBeenCalledTimes(2);
  expect(store.getState().toolRuns.find(t => t.taskId === resumedId && t.workflowNodeId === rejected.id)?.result).toBe(WORKFLOW_SKIPPED_RESULT);
  await expect(importVaultBackup((await store.getState().exportWorkbenchBackup('5678', true)).file, '5678')).resolves.toBeDefined();
});
it('resolves legacy continuation prefixes without replay and rejects missing prerequisite artifacts', async () => {
  const a = newWorkflowNode('create_document', 0), b = newWorkflowNode('generate_document', 1);
  const d = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [a, b], edges: [{ from: a.id, to: b.id }] });
  await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockRejectedValue(new Error('temporary failure'));
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow();
  const original = store.getState().taskRuns[0];
  await expect(store.getState().resumeWorkflow(original.id, b.id, false)).rejects.toThrow();
  const retry = store.getState().taskRuns[0];
  // Simulate dev.29's omitted prefix in a failed continuation.
  store.setState(state => ({ taskRuns: state.taskRuns.map(t => t.id === retry.id ? { ...t, toolRunIds: t.toolRunIds.slice(1), artifactIds: [] } : t),
    toolRuns: state.toolRuns.filter(t => t.id !== retry.toolRunIds[0]), artifacts: state.artifacts.filter(a => a.taskId !== retry.id) }));
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _c, finish) => { finish?.('stop'); return 'recovered'; });
  const finalId = await store.getState().resumeWorkflow(retry.id, b.id, false);
  expect(store.getState().taskRuns.find(t => t.id === finalId)?.toolRunIds).toHaveLength(2);
  store.setState(state => ({ artifacts: state.artifacts.filter(a => a.taskId !== original.id) }));
  await expect(store.getState().resumeWorkflow(retry.id, b.id, false)).rejects.toThrow('前置成果已丢失');
  expect(completeModel).toHaveBeenCalledTimes(3);
});
it('blocks execution when initial run record cannot persist', async () => {
  const d = await definition(true); await store.getState().saveProfile(profile, 'fixture-key');
  vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('quota'); });
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('保存失败');
  expect(completeModel).not.toHaveBeenCalled(); expect(store.getState().taskRuns[0].status).toBe('failed');
});
it('retains completed artifacts on storage failure and retryStorage never reruns the model', async () => {
  const d = await definition(true); await store.getState().saveProfile(profile, 'fixture-key');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _c, finish) => { finish!('stop'); return 'saved result'; });
  const original = localStorage.setItem.bind(localStorage);
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => { if (store.getState().artifacts.length) throw new DOMException('quota'); original(key, value); });
  await expect(store.getState().startWorkflow(d.id, d.revision, input, profile.id, false)).rejects.toThrow('保存失败');
  expect(store.getState().artifacts).toHaveLength(1); expect(store.getState().toolRuns).toHaveLength(1);
  spy.mockRestore(); await store.getState().retryStorage(); await store.getState().lock(); await store.getState().unlock('1234');
  expect(store.getState().artifacts[0].content).toBe('saved result\n'); expect(store.getState().taskRuns[0].status).toBe('failed');
  expect(completeModel).toHaveBeenCalledTimes(1);
});
it('aborts an authorized account workflow on logout and rejects late completion', async () => {
  useAuthStore.setState({ isAuthenticated: true, user: { id: 42, email: 'workflow@example.test', username: 'fixture', is_active: true, is_superuser: false, user_type: 'regular', created_at: '' } });
  store.setState({ accountModel: { userId: 42, model: 'account-fixture' } });
  const d = await definition(true); let finish!: (value: { content: string; model: string }) => void;
  vi.mocked(completeAccountModel).mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const pending = store.getState().startWorkflow(d.id, d.revision, input, ACCOUNT_MODEL_ID, true), rejected = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(finish).toBeDefined());
  useAuthStore.setState({ isAuthenticated: false, user: null }); expect(vi.mocked(completeAccountModel).mock.calls[0][1].aborted).toBe(true);
  finish({ content: 'late', model: 'fixture' }); await rejected;
  expect(store.getState().artifacts).toHaveLength(0); expect(store.getState().taskRuns[0].status).toBe('cancelled');
});

it('does not switch a pending reference event to new text after updating its source', async () => {
  const w = await definition();
  await store.getState().saveWorkflowSchedule({ id: 'review', workflowId: w.id, workflowRevision: w.revision,
    kind: 'event', eventName: 'reference.added', eventInput: 'csv', input: { reference: '', csv: '' },
    enabled: true, status: 'enabled', profileId: '', updatedAt: new Date().toISOString() });
  await store.getState().saveReferenceDocument('pending.csv', 'not CSV');
  await vi.waitFor(() => expect(store.getState().workflowSchedules[0].status).toBe('error'));
  const original = store.getState().referenceDocuments[0];
  await store.getState().saveReferenceDocument('pending.csv', input.csv, { replace: original });
  const events = store.getState().workflowSchedules[0].pendingEvents!;
  expect(events).toHaveLength(1);
  await expect(store.getState().runWorkflowSchedule('review', true, events[0].id)).rejects.toThrow('已变更');
  expect(store.getState().taskRuns).toHaveLength(0);
});

it('maps future CSV events, rejects stale approvals and ignores replay after another result and restart', async () => {
  const w = await definition();
  await store.getState().saveWorkflowSchedule({ id: 'inbox', workflowId: w.id, workflowRevision: w.revision,
    kind: 'event', eventName: 'reference.added', eventInput: 'csv', input: { reference: '', csv: '' },
    enabled: true, status: 'enabled', profileId: '', updatedAt: new Date().toISOString() });
  const a = await store.getState().saveReferenceDocument('a.csv', input.csv);
  await vi.waitFor(() => expect(store.getState().workflowSchedules[0].lastEventId).toBeTruthy());
  await store.getState().saveReferenceDocument('broken.csv', 'not csv');
  await vi.waitFor(() => expect(store.getState().workflowSchedules[0].status).toBe('error'));
  await store.getState().saveReferenceDocument('b.csv', 'month,sales\nFeb,25');
  const [bad, next] = store.getState().workflowSchedules[0].pendingEvents!;
  await expect(store.getState().runWorkflowSchedule('inbox', true, next.id)).rejects.toThrow('已改变');
  await store.getState().skipWorkflowEvent('inbox', bad.id);
  await vi.waitFor(() => expect(store.getState().workflowSchedules[0].pendingEvents).toEqual([]), { timeout: 3000 });
  expect(store.getState().taskRuns.map(t => t.workflow?.input.csv)).toEqual(['month,sales\nFeb,25', input.csv]);
  await store.getState().lock(); await store.getState().unlock('1234');
  await store.getState().triggerWorkflowEvent('reference.added', { sourceId: a });
  expect(store.getState().taskRuns).toHaveLength(2);
});

it('resumes only a failed PPTX export after removing the upstream model and reopens the encrypted backup locally', async () => {
  const presentation = await import('@/officeTasks/pptxDesign');
  const { reopenFilePort } = await import('@/workflows/filePort');
  const { default: JSZip } = await import('jszip');
  const doc = newWorkflowNode('generate_document', 0), deck = newWorkflowNode('build_presentation', 1), file = newWorkflowNode('export_file', 2);
  file.title = '季度总结';
  const saved = await store.getState().saveWorkflow({ ...newWorkflow(), nodes: [doc, deck, file], edges: [{ from: doc.id, to: deck.id }, { from: deck.id, to: file.id }] });
  await store.getState().saveProfile({ ...profile, mode: 'relay', baseUrl: 'https://fixture.example/v1' }, 'fixture-key');
  vi.mocked(completeModel).mockImplementation(async (_p, _k, _m, _s, _c, finish) => { finish!('stop'); return '# Review\n\nOriginal findings'; });
  vi.spyOn(presentation, 'exportDesignedPptx').mockRejectedValueOnce(new Error('renderer unavailable'));
  await expect(store.getState().startWorkflow(saved.id, saved.revision, input, profile.id, true)).rejects.toThrow('renderer unavailable');
  const failed = store.getState().taskRuns[0];
  await store.getState().removeProfile(profile.id);
  await store.getState().lock(); await store.getState().unlock('1234');
  const resumedId = await store.getState().resumeWorkflow(failed.id, undefined, false);
  const { data } = await importVaultBackup((await store.getState().exportWorkbenchBackup('5678', false)).file, '5678');
  const task = data.taskRuns!.find(t => t.id === resumedId)!;
  expect(task).toMatchObject({ status: 'succeeded', resumeFromNodeId: file.id });
  const reopen = (items = data.artifacts!) => reopenFilePort(task, task.toolRunIds[2], data.toolRuns!, items, new AbortController().signal);
  const result = await reopen();
  expect(result.file!.name).toBe('季度总结.pptx');
  const zip = await JSZip.loadAsync(result.file!.bytes);
  expect(await zip.file('ppt/slides/slide1.xml')!.async('text')).toContain('Original findings');
  await expect(reopen(data.artifacts!.filter(a => a.taskId !== task.id))).rejects.toThrow('缺失');
  await expect(reopen(data.artifacts!.map(a => ({ ...a, content: 'edited' })))).rejects.toThrow('摘要不匹配');
  expect(completeModel).toHaveBeenCalledTimes(1);
});
