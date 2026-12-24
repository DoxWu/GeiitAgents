import { webcrypto } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { TextDecoder, TextEncoder } from 'node:util';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { useWorkbenchStore as store, VAULT_STORAGE_KEY } from '../workbenchStore';
import * as backup from '@/services/vaultBackup';
import { PrivateVault } from '@/services/privateVault';
import { vaultBackupFixture } from '@/test/vaultBackupFixture';
import { personalDraft } from '@/personal/itemDraft';
import { MemoryDirectory } from '@/fileOrganizer/testDirectory';
import { snapshotText } from '@/fileOrganizer/textEdit';
import { newCompositionShape } from '@/officeTasks/composition';
import { workImageFromDataUrl } from '@/services/workbenchImages';
import { generatedImageFromBase64 } from '@/services/generatedImages';
import * as mcp from '@/services/localMcp';
import { bindingGroups, boundAgent } from '@/services/restoreBindings';
import { newWorkflow, newWorkflowNode } from '@/workflows/definition';
import { newAgent } from '@/agents/definition';

beforeEach(async () => {
  vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('TextDecoder', TextDecoder); vi.stubGlobal('Blob', NodeBlob);
  await store.getState().lock(); localStorage.clear();
});
afterEach(async () => { vi.restoreAllMocks(); await store.getState().lock(); vi.unstubAllGlobals(); });
async function fixture() { return (await backup.exportVaultBackup(await vaultBackupFixture(), '1234', true)).file; }

it('parks restored triggers and explicitly rebinds only an exact MCP installation and tool schema', async () => {
  const pkg = { id: crypto.randomUUID(), ecosystem: 'npm' as const, name: '@example/server', version: '1.2.3', entryPoints: ['server'] };
  const installed = { ...pkg, id: crypto.randomUUID() };
  const tool = { name: 'query', description: 'query', inputSchema: { type: 'object', properties: {} } };
  const resource = { ...mcp.localMcpResource(pkg, { connectionId: crypto.randomUUID(), installationId: pkg.id, entryPoint: 'server', args: ['old'] },
    tool, mcp.localMcpInputContract(tool), { TOKEN: 'synthetic-old' }), localSchemaHash: await mcp.schemaHash(tool) };
  const agent = { ...newAgent(), instructions: 'Use the tool', capabilities: [resource] };
  const node = { ...newWorkflowNode('agent', 0), agent, bindings: { context: { source: 'reference' as const, value: '' } } };
  const local = { ...newWorkflow(), revision: 1, nodes: [newWorkflowNode('create_document', 0)] };
  const workflow = { ...newWorkflow(), revision: 1, nodes: [node] };
  const now = new Date().toISOString();
  const { file } = await backup.exportVaultBackup({ profiles: [], conversations: [], capabilities: [resource],
    agents: [agent], workflows: [workflow, local], workflowDraft: workflow,
    workflowSchedules: [{ id: 'trigger', workflowId: local.id, workflowRevision: 1, kind: 'event', eventName: 'todo.completed',
      input: { reference: '', csv: '' }, profileId: '', enabled: true, status: 'enabled', nextRunAt: now,
      updatedAt: now, pendingEvents: [{ id: 'queued', sourceId: 'item', createdAt: now }] }] }, '1234');
  const list = vi.spyOn(mcp, 'listLocalMcpPackages').mockResolvedValue([installed]);
  const discover = vi.spyOn(mcp, 'discoverLocalMcp').mockResolvedValue([tool]);
  const close = vi.spyOn(mcp, 'disconnectLocalMcpSession').mockResolvedValue();
  const call = vi.spyOn(mcp, 'callLocalMcp');
  await store.getState().prepareWorkbenchRestore(file, '1234', 'new-pass');
  await store.getState().commitWorkbenchRestore(store.getState().vaultRestorePreview!.id);
  await store.getState().unlock('new-pass');
  expect(list).not.toHaveBeenCalled();
  expect(store.getState().workflowSchedules[0]).toMatchObject({ enabled: false, status: 'paused', pendingEvents: [{ id: 'queued' }] });
  const group = bindingGroups(store.getState())[0], frozen = store.getState().agents[0];
  expect(group[0].localEnv).toEqual({});
  expect(() => mcp.localMcpConfig(group[0])).toThrow('重新绑定');
  const bind = (installationId: string) => store.getState().rebindLocalMcp(group[0], { installationId, args: ['new'], env: { T: 'synthetic' } }, new AbortController().signal);
  await expect(bind(pkg.id)).rejects.toThrow('版本');
  expect(discover).not.toHaveBeenCalled();
  discover.mockResolvedValueOnce([{ ...tool, inputSchema: { ...tool.inputSchema, additionalProperties: false } }]);
  await expect(bind(installed.id)).rejects.toThrow('结构已变化');
  expect(store.getState().capabilities[0]).toEqual(group[0]);
  await bind(installed.id);
  expect(close).toHaveBeenCalledTimes(2);
  expect(call).not.toHaveBeenCalled();
  await store.getState().lock(); await store.getState().unlock('new-pass');
  const state = store.getState();
  expect(bindingGroups(state)).toEqual([]);
  for (const r of [state.capabilities[0], state.agents[0].capabilities![0], state.workflows[0].nodes[0].agent!.capabilities![0],
    state.workflowDraft!.nodes[0].agent!.capabilities![0], boundAgent(frozen, state).capabilities![0]]) {
    expect(r).toMatchObject({ localPackage: installed, localArgs: ['new'], localEnv: { T: 'synthetic' } });
  }
  expect(frozen.capabilities![0].localRebindRequired).toBe(true);
  const exported = await state.exportWorkbenchBackup('1234', false);
  expect((await backup.importVaultBackup(exported.file, '1234')).data.capabilities![0].localEnv).toEqual({});
});

it('exports and restores extended generated formats and animation settings without conversion', async () => {
  const results = [generatedImageFromBase64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>').toString('base64')), generatedImageFromBase64('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7')];
  await store.getState().unlock('old-pass');
  for (const [index, result] of results.entries()) await store.getState().saveImageTask({ id: `extended-${index}`, name: `extended-${index}`, updatedAt: new Date().toISOString(), draft: { prompt: 'synthetic', shapes: [], references: [], result, output: index ? { format: 'gif', frameCount: 9, frameDurationMs: 200, autoSize: true } : { format: 'svg' } } });
  const exported = await store.getState().exportWorkbenchBackup('1234', false);
  await store.getState().lock();
  await store.getState().prepareWorkbenchRestore(exported.file, '1234', 'new-pass');
  await store.getState().commitWorkbenchRestore(store.getState().vaultRestorePreview!.id);
  await store.getState().unlock('new-pass');
  expect(store.getState().imageTasks.map(task => task.draft.result?.dataUrl).sort()).toEqual(results.map(image => image.dataUrl).sort());
  expect(store.getState().imageTasks.find(task => task.id === 'extended-1')?.draft.output?.autoSize).toBe(true);
});

it('persists a generated result larger than the upload limit through lock and encrypted backup restore', async () => {
  const result = workImageFromDataUrl(`data:image/png;base64,${btoa('\x89PNG\r\n\x1a\n' + '\0'.repeat(5_000_000 - 8))}`, 'large-generated.png');
  const task = { id: 'large-image', name: 'Large generated image', updatedAt: new Date().toISOString(), draft: { prompt: 'synthetic', shapes: [], references: [], result } };
  await store.getState().unlock('old-pass');
  await store.getState().saveImageTask(task);
  await store.getState().lock();
  await store.getState().unlock('old-pass');
  expect(store.getState().imageTasks[0].draft.result).toEqual(result);
  const exported = await store.getState().exportWorkbenchBackup('1234', false);
  await store.getState().lock();
  await store.getState().prepareWorkbenchRestore(exported.file, '1234', 'new-pass');
  await store.getState().commitWorkbenchRestore(store.getState().vaultRestorePreview!.id);
  await store.getState().unlock('new-pass');
  expect(store.getState().imageTasks[0].draft.result).toEqual(result);
});

it('exports current debounced drafts even when persistence is out of quota', async () => {
  await store.getState().unlock('old-pass');
  const draft = personalDraft(undefined, 'note'); draft.input.content = 'latest unsaved edit';
  store.getState().stagePersonalDraft(draft);
  const saved = localStorage.getItem(VAULT_STORAGE_KEY);
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
  const result = await store.getState().exportWorkbenchBackup('1234', false);
  const data = (await backup.importVaultBackup(result.file, '1234')).data;
  expect(data.personalDrafts?.[0].input.content).toBe('latest unsaved edit');
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBe(saved);
  write.mockRestore();
});

it('exports the current image task before its debounce even when storage is full', async () => {
  await store.getState().unlock('old-pass');
  const task = { id: 'unsaved-image', name: 'Image draft', updatedAt: new Date().toISOString(), draft: { prompt: 'latest image edit', shapes: [newCompositionShape(0)], references: [] } };
  store.getState().queueImageTask(task);
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
  const result = await store.getState().exportWorkbenchBackup('1234', false);
  expect((await backup.importVaultBackup(result.file, '1234')).data.imageTasks).toEqual([task]);
  write.mockRestore();
});

it('requires locked preview and confirmation, restores under new password without replay', async () => {
  const file = await fixture(); await store.getState().unlock('old-pass');
  await expect(store.getState().prepareWorkbenchRestore(file, '1234', 'new-pass')).rejects.toThrow('锁定');
  await store.getState().lock(); const old = localStorage.getItem(VAULT_STORAGE_KEY);
  const network = vi.spyOn(globalThis, 'fetch');
  await store.getState().prepareWorkbenchRestore(file, '1234', 'new-pass');
  const preview = store.getState().vaultRestorePreview!;
  expect(preview.replacing).toBe(true); expect(preview.summary.artifacts).toBe(2);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBe(old);
  expect(JSON.stringify(store.getState())).not.toContain('synthetic-backup-key');
  await expect(store.getState().commitWorkbenchRestore('wrong-id')).rejects.toThrow();
  await store.getState().commitWorkbenchRestore(preview.id);
  expect(store.getState().unlocked).toBe(false); expect(store.getState().vaultRestorePreview).toBeNull();
  await expect(store.getState().unlock('old-pass')).rejects.toThrow();
  await store.getState().unlock('new-pass');
  expect(store.getState().profiles[0].hasKey).toBe(true);
  expect(store.getState().fileEditVersions[0].before.text).toBe('\uFEFF# 原文\r\n');
  expect(store.getState().personalDrafts).toHaveLength(2); expect(network).not.toHaveBeenCalled();
});

it('creates a vault on a new device and marks unfinished tasks interrupted only on explicit unlock', async () => {
  const source = await vaultBackupFixture(); source.taskRuns![0].status = 'running'; source.fileEditVersions![0].status = 'running';
  const { file } = await backup.exportVaultBackup(source, '1234');
  await store.getState().prepareWorkbenchRestore(file, '1234', '5678');
  expect(store.getState().vaultRestorePreview?.replacing).toBe(false); expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBeNull();
  await store.getState().commitWorkbenchRestore(store.getState().vaultRestorePreview!.id);
  expect(store.getState().taskRuns).toEqual([]);
  await store.getState().unlock('5678');
  expect(store.getState().taskRuns[0].status).toBe('interrupted'); expect(store.getState().fileEditVersions[0].status).toBe('interrupted');
  expect(store.getState().profiles[0].hasKey).toBe(false);
});

it('refuses to replace a newer ciphertext written by another window after preview', async () => {
  const file = await fixture(); await store.getState().prepareWorkbenchRestore(file, '1234', '5678');
  const id = store.getState().vaultRestorePreview!.id;
  const other = new PrivateVault(localStorage, VAULT_STORAGE_KEY); await other.unlock('other-password');
  const newer = localStorage.getItem(VAULT_STORAGE_KEY);
  await expect(store.getState().commitWorkbenchRestore(id)).rejects.toThrow('未覆盖新数据');
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBe(newer);
});

it('preserves the old vault and preview after quota failure and allows explicit retry', async () => {
  const file = await fixture(); await store.getState().unlock('old-pass'); await store.getState().lock();
  const old = localStorage.getItem(VAULT_STORAGE_KEY);
  await store.getState().prepareWorkbenchRestore(file, '1234', '5678'); const id = store.getState().vaultRestorePreview!.id;
  const write = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
  await expect(store.getState().commitWorkbenchRestore(id)).rejects.toThrow('原密钥库未更改');
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBe(old); expect(store.getState().vaultRestorePreview?.id).toBe(id); expect(store.getState().vaultTransferBusy).toBe(false);
  write.mockRestore(); await store.getState().commitWorkbenchRestore(id); await store.getState().unlock('5678');
  expect(store.getState().personalItems).toHaveLength(1);
});

it('invalidates cancelled previews and a late decryption cannot repopulate the preview', async () => {
  const file = await fixture();
  await store.getState().prepareWorkbenchRestore(file, '1234', '5678'); const id = store.getState().vaultRestorePreview!.id;
  store.getState().cancelVaultTransfer(); await expect(store.getState().commitWorkbenchRestore(id)).rejects.toThrow();
  let resolve!: (value: Awaited<ReturnType<typeof backup.prepareVaultReplacement>>) => void;
  const real = await backup.prepareVaultReplacement(file, '1234', '5678');
  vi.spyOn(backup, 'prepareVaultReplacement').mockImplementation(() => new Promise(done => { resolve = done; }));
  const pending = store.getState().prepareWorkbenchRestore(file, '1234', '5678');
  await vi.waitFor(() => expect(resolve).toBeDefined());
  await expect(store.getState().unlock('wrong')).rejects.toThrow('处理中');
  store.getState().cancelVaultTransfer(); resolve(real);
  await expect(pending).rejects.toThrow('取消');
  expect(store.getState().vaultRestorePreview).toBeNull(); expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBeNull();
});

it('cancels export results after lock and freezes the click-time snapshot', async () => {
  await store.getState().unlock('old-pass'); const id = store.getState().newConversation(); store.getState().rename(id, 'before');
  let resolve!: (value: Awaited<ReturnType<typeof backup.exportVaultBackup>>) => void;
  const result = await backup.exportVaultBackup({ profiles: [], conversations: [] }, '1234');
  const exporting = vi.spyOn(backup, 'exportVaultBackup').mockImplementation(() => new Promise(done => { resolve = done; }));
  const pending = store.getState().exportWorkbenchBackup('1234', false);
  store.getState().rename(id, 'after');
  await vi.waitFor(() => expect(resolve).toBeDefined());
  expect(exporting.mock.calls[0][0].conversations[0].title).toBe('before');
  await store.getState().lock(); resolve(result);
  await expect(pending).rejects.toThrow('取消'); expect(store.getState().vaultTransferBusy).toBe(false);
});

it('rechecks cancellation inside the shared write lock before touching storage', async () => {
  const file = await fixture(); await store.getState().prepareWorkbenchRestore(file, '1234', '5678');
  let enter!: () => void;
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn((_name, action) => new Promise((resolve, reject) => { enter = () => { try { resolve(action()); } catch (error) { reject(error); } }; })) } });
  try {
    const pending = store.getState().commitWorkbenchRestore(store.getState().vaultRestorePreview!.id);
    store.getState().cancelVaultTransfer();
    enter(); await expect(pending).rejects.toThrow('取消');
    expect(localStorage.getItem(VAULT_STORAGE_KEY)).toBeNull();
  } finally { Reflect.deleteProperty(navigator, 'locks'); }
});

it('blocks restore until a file operation from the locked session actually finishes', async () => {
  const file = await fixture(); await store.getState().unlock('old-pass');
  const directory = new MemoryDirectory({ 'a.md': 'original' });
  let finish!: () => void;
  const handle = await directory.getFileHandle('a.md'), snapshot = await snapshotText('original');
  handle.readText = () => new Promise(resolve => { finish = () => resolve(snapshot); });
  vi.spyOn(directory, 'getFileHandle').mockResolvedValue(handle);
  const reading = store.getState().openFileEdit(directory, 'a.md', true);
  await vi.waitFor(() => expect(finish).toBeDefined());
  await expect(store.getState().exportWorkbenchBackup('1234', false)).rejects.toThrow('正在运行');
  await store.getState().lock();
  await expect(store.getState().prepareWorkbenchRestore(file, '1234', '5678')).rejects.toThrow('文件操作结束');
  finish(); await expect(reading).rejects.toThrow('锁定');
  await store.getState().prepareWorkbenchRestore(file, '1234', '5678');
  expect(store.getState().vaultRestorePreview).not.toBeNull();
});
