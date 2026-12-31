import { validateEditorProjects } from './editorProjects';
import { validateReferenceDocuments } from './references';
import { readSnapshot, serializeSnapshot, vaultImageBytes } from './vaultAssets';
import { validateImageStudio, validateImageTasks } from '@/officeTasks/composition';
import type { VaultData } from "@/types/workbench";
import { freezeShards, readShards, sealShards, type ShardCache } from './vaultShards';
import type { ShardCommit, VaultStorage } from './privateVaultStorage';
import { decodeBase64 as decode, encodeBase64 as encode } from './binaryBase64';
import { MAX_VAULT_SNAPSHOT_BYTES } from './workbenchCapacity';
export { MAX_VAULT_SNAPSHOT_BYTES } from './workbenchCapacity';

const ITERATIONS = 600_000;
const encoder = new TextEncoder();
const context = encoder.encode("geiit-private-workbench-v1");

// Current clients share this short critical section. Encryption happens outside
// it; IndexedDB also compares the expected ciphertext inside its transaction.
export async function withVaultWriteLock<T>(storageKey: string, operation: () => T): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) return navigator.locks.request('geiit-private-vault:' + storageKey, operation);
  return operation();
}

interface Envelope {
  version: 1;
  salt: string;
  iv: string;
  ciphertext: string;
}

async function derive(password: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" }, material,
    { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  );
}

export class PrivateVault {
  private key: CryptoKey | null = null;
  private salt: Uint8Array | null = null;
  private lastWritten: string | null = null;
  private shards: ShardCache = new Map();
  private legacy = false;
  private epoch = 0;
  private pending: Promise<void> = Promise.resolve();

  constructor(private storage: VaultStorage, readonly storageKey: string) {}

  async exists(): Promise<boolean> { return (await this.storage.getItem(this.storageKey)) !== null; }

  async unlock(password: string): Promise<VaultData> {
    const epoch = ++this.epoch;
    const stored = await this.storage.getItem(this.storageKey);
    let salt: Uint8Array;
    let key: CryptoKey;
    let data: VaultData;
    let parts: ShardCache = new Map(), legacy = false;
    if (!stored) {
      if (password.length < 4) throw new Error("解锁口令至少需要 4 个字符。");
      salt = crypto.getRandomValues(new Uint8Array(16));
      key = await derive(password, salt);
      data = { profiles: [], conversations: [], taskRuns: [], toolRuns: [], artifacts: [] };
    } else {
      try {
        const envelope: Envelope | { version: 2; salt: string; ciphertext: string } = JSON.parse(stored);
        if (envelope.version !== 1 && envelope.version !== 2) throw new Error();
        if (typeof envelope.ciphertext !== 'string' || envelope.ciphertext.length > Math.ceil((MAX_VAULT_SNAPSHOT_BYTES + 16) / 3) * 4) throw new Error();
        salt = decode(envelope.salt);
        if (salt.length !== 16) throw new Error();
        key = await derive(password, salt);
        if (envelope.version === 2) {
          ({ data, parts } = await readShards(this.storage, this.storageKey, stored, envelope.ciphertext, key, () => {
            if (epoch !== this.epoch) throw new Error('密钥库已锁定。');
          }));
        } else {
          const plaintext = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: decode(envelope.iv), additionalData: context }, key, decode(envelope.ciphertext),
          );
          data = readSnapshot(new TextDecoder().decode(plaintext));
          legacy = true;
        }
        if (!Array.isArray(data.profiles) || !Array.isArray(data.conversations)
          || data.workflows !== undefined && !Array.isArray(data.workflows)
          || data.workflowSchedules !== undefined && !Array.isArray(data.workflowSchedules)
          || data.workflowDraft !== undefined && data.workflowDraft !== null && (typeof data.workflowDraft !== 'object' || Array.isArray(data.workflowDraft))
          || data.taskRuns !== undefined && !Array.isArray(data.taskRuns)
          || data.toolRuns !== undefined && !Array.isArray(data.toolRuns)
          || data.artifacts !== undefined && !Array.isArray(data.artifacts)
          || data.referenceDocuments !== undefined && !Array.isArray(data.referenceDocuments)
          || data.personalItems !== undefined && !Array.isArray(data.personalItems)
          || data.personalDrafts !== undefined && !Array.isArray(data.personalDrafts)
          || data.reminderLinks !== undefined && !Array.isArray(data.reminderLinks)
          || data.reminderDrafts !== undefined && !Array.isArray(data.reminderDrafts)
          || data.reminderTemplates !== undefined && !Array.isArray(data.reminderTemplates)
          || data.organizerRuns !== undefined && !Array.isArray(data.organizerRuns)) throw new Error();
        if (data.fileEditVersions !== undefined && !Array.isArray(data.fileEditVersions)
          || data.fileEditDraft != null && (typeof data.fileEditDraft !== 'object' || Array.isArray(data.fileEditDraft))) throw new Error();
        if (data.workflows?.length || data.workflowDraft || data.taskRuns?.some(t => t.workflow)) {
          const { validateWorkflow, validateWorkflowInput } = await import('@/workflows/definition');
          const { validateWorkflowSchedule } = await import('@/workflows/schedule');
          if ((data.workflows?.length ?? 0) > 30 || new Set(data.workflows?.map(d => d.id)).size !== (data.workflows?.length ?? 0)) throw new Error();
          data.workflows?.forEach(item => validateWorkflow(item));
          data.workflowSchedules?.forEach(item => validateWorkflowSchedule(item));
          if (data.workflowDraft) validateWorkflow(data.workflowDraft, true);
          data.taskRuns?.forEach(t => { if (t.workflow) { validateWorkflow(t.workflow.definition); validateWorkflowInput(t.workflow.input); } });
        }
        if (data.reminderLinks?.length || data.reminderDrafts?.some(d => d.itemId !== undefined)) {
          const { validateReminderLinks } = await import('@/personal/reminderLinks');
          validateReminderLinks(data.reminderLinks ?? [], data.personalItems ?? [], data.reminderDrafts ?? []);
        }
        if (data.imageDraft) validateImageStudio(data.imageDraft);
        if (data.editorProjects !== undefined) validateEditorProjects(data.editorProjects);
        if (data.referenceDocuments !== undefined) validateReferenceDocuments(data.referenceDocuments);
        if (data.imageTasks !== undefined) validateImageTasks(data.imageTasks);
        if (data.capabilities !== undefined) {
          if (!Array.isArray(data.capabilities) || data.capabilities.length > 100 || new Set(data.capabilities.map(r => r.id)).size !== data.capabilities.length) throw new Error();
          const { validateCapability } = await import('@/agents/capabilities'); data.capabilities.forEach(validateCapability);
        }
        if (data.agents !== undefined && (!Array.isArray(data.agents) || data.agents.length > 100)) throw new Error();
        if (data.agents?.length) {
          const { validateAgent } = await import('@/agents/definition');
          if (new Set(data.agents.map(agent => agent.id)).size !== data.agents.length) throw new Error();
          data.agents.forEach(agent => validateAgent(agent));
        }
        if (data.pptxDraft != null) { const { validatePptxDesign } = await import('@/officeTasks/pptxDesign'); validatePptxDesign(data.pptxDraft); }
        const { validateDocumentTask } = await import('@/officeTasks/document');
        const { validateWorkImage, validateGeneratedWorkImage, MAX_VAULT_IMAGE_BYTES } = await import('@/services/workbenchImages');

        for (const conversation of data.conversations) for (const message of conversation.messages ?? []) for (const image of message.images ?? []) {
          validateWorkImage(image);
        }
        for (const task of data.taskRuns ?? []) {
          if (task.type === 'document.generate-markdown') validateDocumentTask({ title: task.title, instruction: task.instruction,
            outputFormat: task.outputFormat, sourceName: task.sourceName, sourceContent: task.sourceContent, referenceImages: task.referenceImages });
          for (const image of task.referenceImages ?? []) { validateGeneratedWorkImage(image); }
        }
        if (vaultImageBytes(data) > MAX_VAULT_IMAGE_BYTES) throw new Error();
      } catch {
        throw new Error("口令错误或本机密钥库已损坏。");
      }
    }
    if (epoch !== this.epoch) throw new Error("密钥库已锁定。");
    this.key = key;
    this.salt = salt;
    this.shards = parts;
    this.legacy = legacy;
    this.lastWritten = stored;
    if (!stored) await this.save(data);
    return data;
  }

  save(data: VaultData): Promise<void> {
    const frozen = this.storage.readShards ? freezeShards(data, this.shards) : null;
    const snapshot = frozen ? '' : serializeSnapshot(data);
    const sizeError = () => new Error('本机工作台数据超过 192 MiB 快照上限，请导出备份后删除不需要的历史或正文。');
    if (snapshot.length > MAX_VAULT_SNAPSHOT_BYTES) return Promise.reject(sizeError());
    const key = this.key;
    const salt = this.salt;
    const epoch = this.epoch;
    const operation = this.pending.catch(() => {}).then(async () => {
      if (!key || !salt || epoch !== this.epoch) throw new Error("密钥库已锁定。");
      const guard = () => { if (epoch !== this.epoch) throw new Error('密钥库已锁定。'); };
      let serialized: string, commit: ShardCommit | undefined;
      if (frozen) {
        const sealed = await sealShards(frozen, this.shards, key, salt, this.storageKey, guard);
        serialized = sealed.serialized;
        commit = { writes: sealed.writes, ids: sealed.ids, retainLegacy: this.legacy };
      } else {
        const plaintext = encoder.encode(snapshot);
        if (plaintext.byteLength > MAX_VAULT_SNAPSHOT_BYTES) throw sizeError();
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: context }, key, plaintext,
        );
        serialized = JSON.stringify({ version: 1, salt: encode(salt), iv: encode(iv), ciphertext: encode(new Uint8Array(ciphertext)) });
      }
      await withVaultWriteLock(this.storageKey, async () => {
        if (epoch !== this.epoch) throw new Error("密钥库已锁定。");
        if (await this.storage.getItem(this.storageKey) !== this.lastWritten) {
          this.lock();
          throw new Error("密钥库已在另一窗口更新，请重新解锁。");
        }
        if (epoch !== this.epoch) throw new Error("密钥库已锁定。");
        await this.storage.setItem(this.storageKey, serialized, this.lastWritten, guard, commit);
        guard();
        if (frozen) { this.shards = frozen.parts; this.legacy = false; }
        this.lastWritten = serialized;
      });
    });
    this.pending = operation;
    return operation;
  }

  async flush(): Promise<void> { await this.pending; }

  lock(): void {
    this.epoch++;
    this.key = null;
    this.salt = null;
    this.shards = new Map();
    this.legacy = false;
    this.lastWritten = null;
    this.storage.close?.();
  }
}
