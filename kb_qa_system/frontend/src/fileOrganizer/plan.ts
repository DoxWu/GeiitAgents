import { MAX_BATCH_BYTES, MAX_BATCH_FILES, MAX_FILE_BYTES } from './limits';

export interface LocalFileEntry {
  path: string; name: string; size: number; modifiedAt: number; type: string;
  identity?: string; issue?: string; needsPermission?: boolean;
}
export interface RenamePlan { source: string; target: string; size: number; modifiedAt?: number; sha256?: string; sourceIdentity?: string;
  status: 'ready' | 'unchanged' | 'conflict' | 'invalid' | 'skipped' | 'permission' | 'completed' | 'review'; reason?: string;
}
export const planStatus: Record<RenamePlan['status'], string> = {
  ready: '可整理', unchanged: '无变化', conflict: '名称冲突', invalid: '无效文件名',
  skipped: '已跳过', permission: '待授权', completed: '已完成', review: '待核对',
};

export const fileNameKey = (name: string) => name.normalize('NFC').toLowerCase();
export function validFileName(name: string): boolean {
  return Boolean(name && name.length <= 240 && name !== '.' && name !== '..' && !/[<>:"/\\|?*]/.test(name)
    && !/[. ]$/.test(name) && !Array.from(name).some(char => char.charCodeAt(0) < 32)
    && !/^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name));
}

function safeName(value: string): string { return value.normalize('NFC').replace(/[<>:"/\\|?*]/g, '_').split('').map(char => char.charCodeAt(0) < 32 ? '_' : char).join('').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 180) || '未命名文件'; }
export function proposeName(file: LocalFileEntry, prefix: string): string {
  const dot = file.name.lastIndexOf('.'); const ext = dot > 0 ? file.name.slice(dot) : ''; const stem = dot > 0 ? file.name.slice(0, dot) : file.name;
  const date = new Date(file.modifiedAt); const stamp = Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : '未定日期';
  const safePrefix = prefix.trim() ? safeName(prefix).slice(0, 40) + '_' : '';
  const safeExt = ext ? safeName(ext).toLowerCase().slice(0, 20) : '';
  return `${safePrefix}${stamp}_${safeName(stem).slice(0, 150)}${safeExt}`;
}

export function makeRenamePlan(files: LocalFileEntry[], prefix: string, destinationNames?: string[], preserveNames = false): RenamePlan[] {
  const sourceNames = new Set<string>(), ambiguous = new Set<string>();
  for (const file of files) {
    const key = fileNameKey(file.path);
    if (sourceNames.has(key)) ambiguous.add(key);
    sourceNames.add(key);
  }
  const occupied = new Set(destinationNames?.map(fileNameKey) ?? files.map(file => fileNameKey(file.path)));
  const targets = new Set<string>(), lastSuffix = new Map<string, number>();
  return files.map((file): RenamePlan => {
    const base = { source: file.path, size: file.size, modifiedAt: file.modifiedAt, sourceIdentity: file.identity };
    const reason = file.issue || (file.size > MAX_FILE_BYTES ? '单个文件超过 64 MiB' : '');
    if (reason) return { ...base, target: '', status: file.needsPermission ? 'permission' : 'skipped', reason };
    if (ambiguous.has(fileNameKey(file.path))) return { ...base, target: '', status: 'conflict', reason: '源文件名大小写或规范化后重复' };
    const target = preserveNames ? file.name : proposeName(file, prefix);
    // Long filenames can share the same truncated stem across many batches.
    const key = fileNameKey(target);
    let unique = target, count = lastSuffix.get(key) ?? 1;
    while (targets.has(fileNameKey(unique))) unique = target.replace(/(\.[^.]+)?$/, `_${++count}$1`);
    lastSuffix.set(key, count);
    targets.add(fileNameKey(unique));
    const same = !destinationNames && unique === file.name;
    const conflict = occupied.has(fileNameKey(unique)) && !same;
    return { ...base, target: unique, status: !validFileName(file.path) || !validFileName(unique) ? 'invalid' : conflict ? 'conflict' : same ? 'unchanged' : 'ready' };
  });
}

// Keep precomputed targets across batches. Never re-plan against a directory
// containing outputs of a previous batch, or prefix those files a second time.
export function splitBatches(plan: RenamePlan[]): RenamePlan[][] {
  const batches: RenamePlan[][] = [];
  let bytes = 0;
  for (const item of plan) {
    if (item.status !== 'ready') continue;
    if (!Number.isSafeInteger(item.size) || item.size < 0 || item.size > MAX_FILE_BYTES) throw new Error('文件大小不适合整理：' + item.source);
    if (!batches.length || batches[batches.length - 1].length >= MAX_BATCH_FILES || bytes + item.size > MAX_BATCH_BYTES) {
      batches.push([]); bytes = 0;
    }
    batches[batches.length - 1].push(item); bytes += item.size;
  }
  return batches;
}

export function planMarkdown(plan: RenamePlan[]): string {
  const escape = (text: string) => text.replace(/[\\|]/g, '\\$&').replace(/[\r\n]/g, ' ');
  return ['# 文件整理变更清单', '', '| 原路径 | 新文件名 | 大小（字节） | 状态 |', '| --- | --- | ---: | --- |',
    ...plan.map(item => `| ${escape(item.source)} | ${escape(item.target)} | ${item.size} | ${planStatus[item.status]}${item.reason ? '：' + escape(item.reason) : ''} |`), ''].join('\n');
}
