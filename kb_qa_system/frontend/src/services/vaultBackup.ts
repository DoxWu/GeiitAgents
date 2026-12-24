import { readSnapshot, serializeSnapshot } from './vaultAssets';
import { localResources, prepareRestoredBindings } from './restoreBindings';
import type { VaultData } from '@/types/workbench';
import { PrivateVault } from './privateVault';
import { validateVaultBackup } from './vaultBackupSchema';
import { decodeBase64, encodeBase64 as encode64 } from './binaryBase64';
import { MAX_VAULT_BACKUP_BYTES, MAX_VAULT_SNAPSHOT_BYTES } from './workbenchCapacity';
export { MAX_VAULT_BACKUP_BYTES } from './workbenchCapacity';

const MAX_PAYLOAD_BYTES = MAX_VAULT_SNAPSHOT_BYTES + 1024;
const FORMAT = 'geiit-workbench-backup';
const ITERATIONS = 600000;
const encoder = new TextEncoder(), aad = encoder.encode(FORMAT + ':1');
export interface VaultBackupSummary {
  editorProjects?: number;
  reminderLinks?: number;
  restoreSteps?: string[];
  localMcpCredentials?: number;
  capabilities?: number; hasImageDraft?: boolean;
  exportedAt: string;
  workflows: number;
  profiles: number; apiKeys: number; conversations: number; messages: number; tasks: number; artifacts: number;
  agents: number; hasPptxDraft: boolean; personalItems: number; personalDrafts: number; reminderDrafts: number; reminderTemplates: number; organizerRuns: number; fileEditVersions: number; fileEditDrafts: number;
}
export function summarizeVault(data: VaultData, exportedAt: string): VaultBackupSummary {
  const restoreSteps: string[] = [];
  const missing = data.profiles.filter(profile => profile.mode !== 'local' && !profile.apiKey).length;
  const interrupted = data.taskRuns?.filter(task => ['running', 'interrupted'].includes(task.status)).length ?? 0;
  if (missing) restoreSteps.push('在模型连接中补填 ' + missing + ' 个云端连接的密钥。');
  if (localResources(data).length) restoreSteps.push('在桌面版重新绑定本机 MCP，核对包、启动参数和工具结构。');
  if (interrupted) restoreSteps.push('在长任务或文档历史中核对 ' + interrupted + ' 个中断任务，确认后再继续。');
  if (data.organizerRuns?.length || data.fileEditDraft || data.fileEditVersions?.length) restoreSteps.push('重新选择本机目录并核对实际文件，历史记录不能恢复目录权限。');
  if (data.reminderLinks?.length || data.reminderDrafts?.some(d => d.attempt)) restoreSteps.push('登录原账号核查关联提醒和未确认提交；备份只恢复本机记录，不改变服务器投递。');
  if (data.workflowSchedules?.length) restoreSteps.push('触发器恢复后暂停。复核修订、账号与待处理事件后手动启用。');
  if (data.conversations.some(c => c.kind === 'knowledge-answer')) restoreSteps.push('知识库回答是快照；需要继续检索时，请单独恢复本地知识库。');
  return { exportedAt, editorProjects: data.editorProjects?.length ?? 0, restoreSteps, localMcpCredentials: localMcpCredentials(data), capabilities: data.capabilities?.length ?? 0, hasImageDraft: Boolean(data.imageDraft || data.imageTasks?.length), workflows: data.workflows?.length ?? 0, profiles: data.profiles.length, apiKeys: data.profiles.filter(p => p.apiKey).length, conversations: data.conversations.length, messages: data.conversations.reduce((n, c) => n + c.messages.length, 0),
    tasks: data.taskRuns?.length ?? 0, artifacts: data.artifacts?.length ?? 0, agents: data.agents?.length ?? 0, hasPptxDraft: Boolean(data.pptxDraft), personalItems: data.personalItems?.length ?? 0, personalDrafts: data.personalDrafts?.length ?? 0,
    reminderLinks: data.reminderLinks?.length ?? 0, reminderDrafts: data.reminderDrafts?.length ?? 0, reminderTemplates: data.reminderTemplates?.length ?? 0, organizerRuns: data.organizerRuns?.length ?? 0, fileEditVersions: data.fileEditVersions?.length ?? 0, fileEditDrafts: data.fileEditDraft ? 1 : 0 };
}
/** Covers nested immutable agent/workflow/task snapshots as well as the library. */
function localMcpCredentials(value: unknown, redact = false): number {
  if (!value || typeof value !== 'object') return 0;
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + localMcpCredentials(item, redact), 0);
  const record = value as Record<string, unknown>;
  if (record.kind === 'mcp' && record.transport === 'stdio') {
    const count = Number(Boolean(Array.isArray(record.localArgs) && record.localArgs.length || record.localEnv && Object.keys(record.localEnv).length));
    if (redact) { record.localArgs = []; record.localEnv = {}; }
    return count;
  }
  return Object.values(record).reduce<number>((sum, item) => sum + localMcpCredentials(item, redact), 0);
}
function fail(): never { throw new Error('备份格式无效或版本不兼容，当前工作台未更改。'); }
function record(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(); return value as Record<string, unknown>; }
function decode64(value: unknown, max: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== 'string' || value.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4) fail();
  try { const bytes = decodeBase64(value); if (bytes.length > max) fail(); return bytes; } catch { return fail(); }
}
function passwordCheck(password: string) { if (password.length < 4 || password.length > 256) throw new Error('口令需要 4–256 个字符。'); }
async function derive(password: string, salt: Uint8Array<ArrayBuffer>) {
  passwordCheck(password);
  const material = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
export async function exportVaultBackup(source: VaultData, password: string, includeKeys = false): Promise<{ file: Blob; summary: VaultBackupSummary }> {
  passwordCheck(password);
  // JSON snapshot precedes awaits: later UI edits cannot mutate this export.
  const serialized = serializeSnapshot(source);
  if (serialized.length > MAX_VAULT_SNAPSHOT_BYTES) throw new Error('工作台数据超过 192 MiB 备份上限。');
  const data = readSnapshot(serialized) as VaultData;
  if (!includeKeys) { data.profiles = data.profiles.map(p => ({ ...p, apiKey: '' })); localMcpCredentials(data, true); }
  await validateVaultBackup(data);
  const exportedAt = new Date().toISOString(), payload = encoder.encode(serializeSnapshot({ version: 1, exportedAt, data }));
  if (payload.byteLength > MAX_PAYLOAD_BYTES) throw new Error('工作台数据超过 192 MiB 备份上限。');
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, await derive(password, salt), payload);
  return { file: new Blob([JSON.stringify({ format: FORMAT, version: 1, kdf: 'PBKDF2-SHA256', iterations: ITERATIONS, cipher: 'AES-256-GCM', salt: encode64(salt), iv: encode64(iv), ciphertext: encode64(new Uint8Array(encrypted)) })], { type: 'application/json' }), summary: summarizeVault(data, exportedAt) };
}
export async function importVaultBackup(file: Blob, password: string): Promise<{ data: VaultData; summary: VaultBackupSummary }> {
  passwordCheck(password);
  if (!file.size || file.size > MAX_VAULT_BACKUP_BYTES) throw new Error('备份文件为空或超过 260 MiB。');
  let envelope: Record<string, unknown>;
  try { const bytes = await file.arrayBuffer(); if (bytes.byteLength > MAX_VAULT_BACKUP_BYTES) fail(); envelope = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))); } catch { return fail(); }
  const fields = ['format', 'version', 'kdf', 'iterations', 'cipher', 'salt', 'iv', 'ciphertext'];
  if (Object.keys(envelope).some(key => !fields.includes(key)) || envelope.format !== FORMAT || envelope.version !== 1 || envelope.kdf !== 'PBKDF2-SHA256' || envelope.iterations !== ITERATIONS || envelope.cipher !== 'AES-256-GCM') return fail();
  const salt = decode64(envelope.salt, 16), iv = decode64(envelope.iv, 12), ciphertext = decode64(envelope.ciphertext, MAX_PAYLOAD_BYTES + 16);
  if (salt.length !== 16 || iv.length !== 12 || ciphertext.length < 17) return fail();
  const key = await derive(password, salt); let plain: ArrayBuffer;
  try { plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ciphertext); }
  catch { throw new Error('备份口令不正确或文件已损坏，当前工作台未更改。'); }
  let payload: Record<string, unknown>;
  try { payload = record(readSnapshot(new TextDecoder('utf-8', { fatal: true }).decode(plain))); } catch { return fail(); }
  if (Object.keys(payload).some(key => !['version', 'exportedAt', 'data'].includes(key)) || payload.version !== 1 || typeof payload.exportedAt !== 'string' || !Number.isFinite(Date.parse(payload.exportedAt))) return fail();
  const data = await validateVaultBackup(payload.data);
  return { data, summary: summarizeVault(data, payload.exportedAt) };
}
/** Prepare the replacement entirely off to the side, using a new local key.
 * No user storage is changed and no plaintext is returned to the UI preview. */
export async function prepareVaultReplacement(file: Blob, backupPassword: string, localPassword: string) {
  passwordCheck(localPassword);
  const { data, summary } = await importVaultBackup(file, backupPassword);
  return prepareReplacement(data, summary, localPassword);
}

export async function prepareMigrationReplacement(serialized: string, oldPassword: string, localPassword: string) {
  passwordCheck(localPassword);
  const prior = new PrivateVault({ getItem: () => serialized, setItem: () => { throw new Error('迁移副本只读。'); } }, 'prior');
  try {
    const data = await prior.unlock(oldPassword);
    await validateVaultBackup(data);
    return await prepareReplacement(data, summarizeVault(data, new Date().toISOString()), localPassword);
  } finally { prior.lock(); }
}

async function prepareReplacement(data: VaultData, summary: VaultBackupSummary, localPassword: string) {
  prepareRestoredBindings(data);
  const memory = new Map<string, string>();
  const storage: Storage = { get length() { return memory.size; }, clear: () => memory.clear(), key: i => [...memory.keys()][i] ?? null, getItem: k => memory.get(k) ?? null, setItem: (k, v) => { memory.set(k, v); }, removeItem: k => { memory.delete(k); } };
  const candidate = new PrivateVault(storage, 'replacement');
  try { await candidate.unlock(localPassword); await candidate.save(data); return { serialized: storage.getItem('replacement')!, summary }; }
  finally { candidate.lock(); storage.clear(); }
}
