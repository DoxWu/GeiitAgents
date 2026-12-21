import { expect, it, vi } from 'vitest';
import { MAX_FILE_BYTES } from './limits';
import { makeRenamePlan, splitBatches } from './plan';
import { listDirectory, recheckPending } from './preview';
import { MemoryDirectory } from './testDirectory';
import { applyRenamePlan } from './apply';

it('never opens hidden files, child directories or links and keeps readable files after a denied lookup', async () => {
  const read = vi.fn(), dir = new MemoryDirectory({ 'report.txt': 'usable' });
  const list = dir.values.bind(dir);
  dir.values = async function* () {
    for (const name of ['.secret', 'subdirectory', 'link']) yield { name, kind: name === '.secret' ? 'file' : name === 'link' ? 'link' : 'directory', getFile: read };
    yield { name: 'denied', kind: 'file', getFile: async () => { throw new DOMException('denied', 'NotAllowedError'); } };
    yield { name: 'video.mp4', kind: 'file', metadata: { size: MAX_FILE_BYTES + 1, identity: 'id', modifiedAt: 0 } };
    yield* list();
  };
  const plan = makeRenamePlan((await listDirectory(dir)).files, 'done');
  expect(read).not.toHaveBeenCalled();
  expect(plan.map(p => p.status)).toEqual(['skipped', 'skipped', 'skipped', 'permission', 'skipped', 'ready']);
  expect(splitBatches(plan)).toEqual([[plan[5]]]);
});

it('splits at 256 MiB and will not retry a replaced source or an occupied target', async () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ name: i + '.md', path: i + '.md', modifiedAt: 1000, size: MAX_FILE_BYTES, type: '', identity: String(i) }));
  const plan = makeRenamePlan(files, 'batch');
  expect(splitBatches(plan).map(b => b.length)).toEqual([4, 1]);
  files[1].identity = 'different';
  const next = recheckPending(plan, files, [plan[4].target]);
  expect(next.map(row => row.status)).toEqual(['ready', 'review', 'ready', 'ready', 'review']);
  const dir = new MemoryDirectory({ '0.md': 'abc' });
  await expect(applyRenamePlan(dir, [{ ...plan[0], size: 3 }])).rejects.toThrow('已被替换');
  expect(dir.closes).toBe(0);
});

it('keeps deterministic suffixes across batches when many long names share a stem', () => {
  const stem = 'a'.repeat(150);
  const rows = Array.from({ length: 1001 }, (_, i) => {
    const name = stem + i + '.txt';
    return { path: name, name, size: 1, modifiedAt: 1000, type: '' };
  });
  const batches = splitBatches(makeRenamePlan(rows, ''));
  expect(batches.map(batch => batch[0].target)).toEqual(['', '_501', '_1001'].map(suffix => '1970-01-01_' + stem + suffix + '.txt'));
});

it('rejects a full destination before touching any file even if it filled after preview', async () => {
  const source = new MemoryDirectory({ 'a.txt': 'fixture' }), target = new MemoryDirectory({});
  target.values = async function* () { for (let i = 0; i < 50_000; i++) yield { kind: 'directory', name: String(i) }; };
  const plan = makeRenamePlan((await listDirectory(source)).files, '', [], true);
  await expect(applyRenamePlan(source, plan, { destination: target })).rejects.toThrow('50,000');
  expect(source.files.has('a.txt')).toBe(true);
  expect(target.files.size).toBe(0);
});
