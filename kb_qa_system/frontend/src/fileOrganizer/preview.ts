import type { OrganizerDirectoryEntry, OrganizerDirectoryHandle } from './apply';
import { MAX_RECOVERY_ENTRIES } from './limits';
import { fileNameKey, type RenamePlan, type LocalFileEntry } from './plan';

export function localEntry(file: File): LocalFileEntry {
  return { path: file.name, name: file.name, size: file.size, modifiedAt: file.lastModified, type: file.type,
    issue: file.name.startsWith('.') ? '隐藏或暂存文件' : undefined };
}

async function describe(entry: OrganizerDirectoryEntry): Promise<LocalFileEntry> {
  const { name, kind, metadata } = entry;
  const base = { path: name, name, size: 0, modifiedAt: 0, type: '' };
  if (name.startsWith('.') || kind === 'hidden') return { ...base, issue: '隐藏或暂存文件' };
  if (kind !== 'file') return { ...base, issue: kind === 'directory' ? '不进入子目录' : '链接或非普通文件' };
  if (metadata) return { ...base, ...metadata };
  try {
    if (entry.issue) throw new Error(entry.issue);
    if (!entry.getFile) return { ...base, issue: '目录不支持文件读取' };
    const file = await entry.getFile();
    return file.name === name ? localEntry(file) : { ...base, issue: '文件名已改变，请重新读取' };
  } catch (error) {
    const code = (error as DOMException)?.name;
    if (code === 'NotAllowedError' || code === 'SecurityError') return { ...base, issue: '请重新选择目录并允许访问', needsPermission: true };
    if (code === 'NotFoundError' || entry.issue === 'NotFoundError') return { ...base, issue: '文件已移走或删除' };
    return { ...base, issue: entry.issue || '文件被占用或无法读取，请检查权限' };
  }
}

export async function destinationNames(handle: OrganizerDirectoryHandle | null, active: () => boolean) {
  const names: string[] = [];
  if (handle) for await (const entry of handle.values()) {
    if (!active()) throw new DOMException('已停止预览。', 'AbortError');
    if (names.length >= MAX_RECOVERY_ENTRIES) throw new Error('目标目录超过 51,000 个条目，无法核对全部重名文件。请先选择较小的目录。');
    names.push(entry.name);
  }
  return names;
}

export async function listDirectory(handle: OrganizerDirectoryHandle, active: () => boolean = () => true) {
  const files: LocalFileEntry[] = [];
  let stages = 0;
  for await (const entry of handle.previewEntries?.() ?? handle.values()) {
    if (!active()) throw new DOMException('已停止预览。', 'AbortError');
    if (files.length >= MAX_RECOVERY_ENTRIES) throw new Error('目录超过 51,000 个条目，无法生成完整清单。请先选择较小的目录。');
    if (entry.name.startsWith('.geiit-stage-')) stages++;
    files.push(await describe(entry));
  }
  return { files, stages };
}

// Re-read only the original candidates; do not enroll new arrivals or rename
// earlier outputs again. Changed files need a new user-approved preview.
export function recheckPending(plan: RenamePlan[], current: LocalFileEntry[], destination?: string[]): RenamePlan[] {
  const files = new Map(current.map(file => [file.path, file]));
  const occupied = new Set((destination ?? current.map(file => file.name)).map(fileNameKey));
  return plan.map(item => {
    if (item.status !== 'review' && item.status !== 'ready') return item;
    const now = files.get(item.source);
    if (!now || now.issue || now.size !== item.size || now.modifiedAt !== item.modifiedAt || now.identity !== item.sourceIdentity) {
      return { ...item, status: 'review', reason: now?.issue || '源文件缺失或已改变，请核对历史' };
    }
    if (occupied.has(fileNameKey(item.target))) return { ...item, status: 'review', reason: '目标已存在，需核对历史' };
    return { ...item, status: 'ready', reason: undefined };
  });
}
