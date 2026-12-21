import { fileNameKey, validFileName, type RenamePlan } from './plan';
import { MAX_BATCH_BYTES, MAX_BATCH_FILES, MAX_FILE_BYTES, MAX_PREVIEW_ENTRIES, MAX_RECOVERY_ENTRIES } from './limits';
import { exclusively } from './operationLock';

export interface OrganizerDirectoryEntry {
  kind: string; name: string; getFile?: () => Promise<File>;
  metadata?: { size: number; modifiedAt: number; identity: string }; issue?: string;
}
export interface OrganizerWritable { write(data: Blob): Promise<void>; close(): Promise<void>; abort?(): Promise<void> }
export interface OrganizerFileHandle {
  readonly identity?: unknown;
  readText?(): Promise<{ text: string; sha256: string; identity?: string }>;
  replaceText?(text: string, sha256: string): Promise<void>;
  getFile(): Promise<File>;
  createWritable(): Promise<OrganizerWritable>;
  isSameEntry?(other: OrganizerFileHandle): Promise<boolean>;
  fingerprint?(): Promise<string>;
  copyFrom?(source: OrganizerFileHandle): Promise<void>;
  removeIfMatches?(sha256: string): Promise<void>;
}
export interface OrganizerDirectoryHandle {
  name?: string;
  identity?: string;
  isSameEntry?(other: OrganizerDirectoryHandle): Promise<boolean>;
  retain?(): void;
  release?(): void;
  values(): AsyncIterable<OrganizerDirectoryEntry>;
  previewEntries?(): AsyncIterable<OrganizerDirectoryEntry>;
  readonly exclusiveCreate?: boolean;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OrganizerFileHandle>;
  removeEntry(name: string): Promise<void>;
}
export interface RecordedRename { source: string; target: string; size: number; sha256: string; stage: string }
export interface RenamePreparation { id: string; changes: RecordedRename[] }
export interface RenameResult extends RenamePreparation { retainedFiles: string[]; warnings: string[] }
export class OrganizerRecoveryError extends Error {
  constructor(readonly retainedFiles: string[], readonly cause: unknown) {
    super('整理未完成，部分副本已保留。请勿删除暂存文件，先检查目录和执行记录。');
  }
}
export { MAX_FILE_BYTES, MAX_BATCH_BYTES } from './limits';

export type Inspection = { outcome: 'applied' | 'not-applied' | 'mixed'; retainedFiles: string[]; details: Map<string, string> };
/** Read-only reconciliation; it never guesses which partial operations to replay. */
export async function inspectRenameOutcome(directory: OrganizerDirectoryHandle, changes: RecordedRename[], destination = directory): Promise<Inspection> {
  return exclusively(() => inspect(directory, changes, destination));
}
async function inspect(directory: OrganizerDirectoryHandle, changes: RecordedRename[], destination: OrganizerDirectoryHandle): Promise<Inspection> {
  if (!changes.length || changes.length > MAX_BATCH_FILES) throw new Error('整理记录无效。');
  const current = await entries(directory);
  const targetEntries = destination === directory ? current : await entries(destination);
  let applied = true, original = true;
  const details = new Map<string, string>();
  const retainedFiles: string[] = [];
  for (const item of changes) {
    if (!validFileName(item.source) || !validFileName(item.target) || !validFileName(item.stage)) throw new Error('整理记录包含无效文件名。');
    const check = async (handle: OrganizerDirectoryHandle, listing: typeof current, name: string) => {
      if (listing.get(fileNameKey(name))?.kind !== 'file') return false;
      return matches(await handle.getFileHandle(name), item);
    };
    const hasSource = current.has(fileNameKey(item.source)), hasTarget = targetEntries.has(fileNameKey(item.target));
    let done = false, untouched = false;
    try {
      done = !hasSource && await check(destination, targetEntries, item.target);
      untouched = !hasTarget && await check(directory, current, item.source);
      details.set(item.source, done ? '已完成，目标摘要匹配' : untouched ? '未应用，源文件完整'
        : hasSource && hasTarget ? '源与目标同时存在，请核对副本' : !hasSource && !hasTarget ? '源与目标都缺失，请核对暂存文件' : '文件类型或摘要不符');
    } catch { details.set(item.source, '读取失败，请检查文件权限或占用情况'); }
    applied &&= done; original &&= untouched;
    if (current.has(fileNameKey(item.stage))) retainedFiles.push((destination !== directory ? '源目录/' : '') + item.stage);
  }
  return { outcome: applied ? 'applied' : original ? 'not-applied' : 'mixed', retainedFiles, details };
}

async function entries(directory: OrganizerDirectoryHandle, limit = MAX_RECOVERY_ENTRIES) {
  const result = new Map<string, OrganizerDirectoryEntry>();
  let count = 0;
  for await (const entry of directory.values()) {
    if (++count > limit) throw new Error(limit === MAX_RECOVERY_ENTRIES ? '目录超过 51,000 个条目，无法完整核验。' : '整理后目录将超过 50,000 个条目，请减少勾选或选择其他目录。');
    result.set(fileNameKey(entry.name), entry);
  }
  return result;
}
async function fileIfPresent(directory: OrganizerDirectoryHandle, name: string) {
  try { return await directory.getFileHandle(name); }
  catch (error) { if ((error as DOMException).name === 'NotFoundError') return null; throw error; }
}
async function digest(file: File): Promise<string> {
  if (file.size > MAX_FILE_BYTES) throw new Error('单个文件最多 64 MiB，请分开处理较大文件。');
  const bytes = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
}
async function matches(handle: OrganizerFileHandle, item: RecordedRename) {
  const file = await handle.getFile();
  return file.size === item.size && await fingerprint(handle, file) === item.sha256;
}
async function fingerprint(handle: OrganizerFileHandle, file: File) {
  if (file.size > MAX_FILE_BYTES) throw new Error('单个文件最多 64 MiB，请分开处理较大文件。');
  return handle.fingerprint ? handle.fingerprint() : digest(file);
}
async function writeFile(handle: OrganizerFileHandle, source: OrganizerFileHandle) {
  if (handle.copyFrom) return handle.copyFrom(source);
  const file = await source.getFile();
  const writer = await handle.createWritable();
  try { await writer.write(file); await writer.close(); }
  catch (error) {
    // close() commits a writable; never commit again after a failed write.
    try { await writer.abort?.(); } catch { /* Report the original error. */ }
    throw error;
  }
}
interface OwnedFile { name: string; handle: OrganizerFileHandle; complete: boolean; item: RecordedRename }
async function createOwned(directory: OrganizerDirectoryHandle, name: string, item: RecordedRename, owned: OwnedFile[]) {
  // The complete normalized name set was checked at preflight. Native creates
  // use CREATE_NEW; the browser needs a last exact lookup for an intervening write.
  if (!directory.exclusiveCreate && await fileIfPresent(directory, name)) throw new Error('检测到目标文件名冲突：' + name);
  const handle = await directory.getFileHandle(name, { create: true });
  const created = { name, handle, complete: false, item }; owned.push(created);
  // File System Access has no exclusive-create primitive. Stop on unexpected
  // data; do not claim atomicity against other applications.
  if ((await handle.getFile()).size !== 0) throw new Error('目标文件已被其他程序写入：' + name);
  return created;
}
async function removeOwned(directory: OrganizerDirectoryHandle, owned: OwnedFile) {
  const current = await fileIfPresent(directory, owned.name);
  if (!current) return;
  if (owned.handle.isSameEntry && !await owned.handle.isSameEntry(current)) throw new Error('文件已被替换，保留现场。');
  if (owned.complete ? !await matches(current, owned.item) : (await current.getFile()).size !== 0) throw new Error('文件内容已改变，保留现场。');
  if (current.removeIfMatches) await current.removeIfMatches(owned.complete ? owned.item.sha256 : 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  else await directory.removeEntry(owned.name);
}

/** Compensating batch, not an OS transaction. Persist metadata before writes.
 * Retain staged files until commit or verified restoration of each source. */
export async function applyRenamePlan(directory: OrganizerDirectoryHandle, plan: RenamePlan[], options: {
  destination?: OrganizerDirectoryHandle;
  signal?: AbortSignal;
  beforeWrite?: (prepared: RenamePreparation) => Promise<void>;
} = {}): Promise<RenameResult> {
  const snapshot = plan.filter(item => item.status === 'ready').map(item => ({ ...item }));
  return exclusively(() => apply(directory, snapshot, options));
}

async function apply(directory: OrganizerDirectoryHandle, ready: RenamePlan[], options: {
  destination?: OrganizerDirectoryHandle;
  signal?: AbortSignal; beforeWrite?: (prepared: RenamePreparation) => Promise<void>;
}): Promise<RenameResult> {
  const guard = () => { if (options.signal?.aborted) throw new DOMException('文件整理已取消。', 'AbortError'); };
  guard();
  const destination = options.destination ?? directory;
  const moving = destination !== directory;
  if (moving && (directory.isSameEntry && await directory.isSameEntry(destination))) throw new Error('源目录与目标目录相同，请使用目录内整理。');
  if (!ready.length || ready.length > MAX_BATCH_FILES) throw new Error('每次请选择 1–500 个可整理文件。');
  const initial = await entries(directory, MAX_PREVIEW_ENTRIES), sources = new Set<string>(), targets = new Set<string>();
  const occupied = moving ? await entries(destination, MAX_PREVIEW_ENTRIES - ready.length) : initial;
  for (const item of ready) {
    if (!validFileName(item.source) || !validFileName(item.target)) throw new Error('仅支持安全的单层文件名，请重新生成清单。');
    const source = fileNameKey(item.source), target = fileNameKey(item.target);
    if (sources.has(source) || targets.has(target) || !moving && source === target) throw new Error('整理计划包含重复文件名或仅大小写变化。');
    if (initial.get(source)?.kind !== 'file' || initial.get(source)?.name !== item.source) throw new Error('目录内容已改变：' + item.source);
    if (occupied.has(target)) throw new Error('检测到目标文件名冲突：' + item.target);
    sources.add(source); targets.add(target);
  }
  const prepared: RenamePreparation = { id: crypto.randomUUID(), changes: [] };
  const originals = new Map<string, OrganizerFileHandle>();
  async function original(name: string) {
    const handle = await directory.getFileHandle(name), prior = originals.get(name);
    if (prior?.isSameEntry && !await prior.isSameEntry(handle)) throw new Error('源文件已被替换：' + name);
    return handle;
  }
  let total = 0;
  for (const [index, item] of ready.entries()) {
    guard();
    const handle = await directory.getFileHandle(item.source), file = await handle.getFile();
    if (item.sourceIdentity && handle.identity !== item.sourceIdentity) throw new Error('预览后的源文件已被替换：' + item.source);
    originals.set(item.source, handle);
    if (file.size !== item.size || item.modifiedAt !== undefined && file.lastModified !== item.modifiedAt) throw new Error('源文件自预览后已改变：' + item.source);
    total += file.size;
    if (total > MAX_BATCH_BYTES) throw new Error('单次整理最多 256 MiB，请分批处理。');
    const sha256 = await fingerprint(handle, file);
    if (item.sha256 !== undefined && sha256 !== item.sha256) throw new Error('文件内容已改变，不能撤销：' + item.source);
    prepared.changes.push({ source: item.source, target: item.target, size: file.size, sha256, stage: '.geiit-stage-' + prepared.id + '-' + index });
  }
  guard(); await options.beforeWrite?.(structuredClone(prepared)); guard();
  const stages: OwnedFile[] = [], targetsOwned: OwnedFile[] = [], deletionAttempts = new Set<string>();
  try {
    for (const item of prepared.changes) {
      guard(); const source = await original(item.source);
      if (!await matches(source, item)) throw new Error('源文件已改变：' + item.source);
      const stage = await createOwned(directory, item.stage, item, stages);
      await writeFile(stage.handle, source);
      if (!await matches(stage.handle, item)) throw new Error('暂存校验失败。');
      stage.complete = true;
    }
    for (const stage of stages) {
      guard(); const target = await createOwned(destination, stage.item.target, stage.item, targetsOwned);
      await writeFile(target.handle, stage.handle);
      if (!await matches(target.handle, stage.item)) throw new Error('目标校验失败。');
      target.complete = true;
    }
    for (const item of prepared.changes) {
      guard();
      const source = await original(item.source);
      if (!await matches(source, item) || !await matches(await destination.getFileHandle(item.target), item)) throw new Error('目录在执行中被修改，已停止删除源文件。');
      deletionAttempts.add(item.source); // removeEntry may delete and then reject.
      if (source.removeIfMatches) await source.removeIfMatches(item.sha256);
      else await directory.removeEntry(item.source);
    }
  } catch (error) {
    const retained = new Set<string>(), unsafe = new Set<string>();
    for (const stage of stages) {
      const item = stage.item;
      try {
        let source = await fileIfPresent(directory, item.source);
        if (!source && deletionAttempts.has(item.source)) {
          if (!stage.complete || !await matches(stage.handle, item)) throw new Error('暂存副本不可用。');
          const restored = await createOwned(directory, item.source, item, []);
          await writeFile(restored.handle, stage.handle); source = restored.handle;
        }
        if (!source || !await matches(source, item)) throw new Error('源文件未恢复或已被其他程序改变。');
      } catch { unsafe.add(item.source); }
    }
    for (const owned of [...targetsOwned, ...stages]) {
      const target = targetsOwned.includes(owned), location = target ? destination : directory;
      const label = moving ? (target ? '目标目录/' : '源目录/') + owned.name : owned.name;
      if (unsafe.has(owned.item.source)) { retained.add(label); continue; }
      try { await removeOwned(location, owned); } catch { retained.add(label); }
    }
    if (unsafe.size || retained.size) throw new OrganizerRecoveryError([...retained], error);
    throw error;
  }
  // Commit reached. Cleanup failure is a warning, never roll back after a stage
  // has been deleted: all renamed files already hold verified data.
  const retainedFiles: string[] = [];
  for (const stage of stages) { try { await removeOwned(directory, stage); } catch { retainedFiles.push((moving ? '源目录/' : '') + stage.name); } }
  return { ...prepared, retainedFiles, warnings: retainedFiles.length ? ['整理已完成，但有暂存副本未能清理，请核对后手动清理。'] : [] };
}
