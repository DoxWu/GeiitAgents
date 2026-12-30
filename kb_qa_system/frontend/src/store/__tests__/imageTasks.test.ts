import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkbenchStore as store, VAULT_STORAGE_KEY } from '../workbenchStore';
import { PrivateVault } from '@/services/privateVault';
import { batchImages, newCompositionShape, removeStudioResult, studioPictures, validateImageTasks, type ImageStudioTask } from '@/officeTasks/composition';
import { MAX_VAULT_IMAGE_BYTES } from '@/services/workbenchImages';
import { generatedImageFromBase64, imageBatch } from '@/services/generatedImages';
import { discardStudioImages, runStudioImage, saveStudioImages, useImageJobs } from '../imageJobs';
import { vaultImageBytes } from '@/services/vaultAssets';

vi.mock('@/services/workbenchModel', async original => ({ ...await original<typeof import('@/services/workbenchModel')>(), getAccountModel: vi.fn().mockResolvedValue(null) }));
const password = 'synthetic-image-task-password';
const task = (id: string): ImageStudioTask => ({ id, name: id, updatedAt: new Date().toISOString(), draft: { prompt: id, canvas: { width: 1536, height: 864, background: '#aabbcc' }, shapes: [newCompositionShape(0)], references: [] } });
beforeEach(async () => { vi.stubGlobal('crypto', webcrypto); localStorage.clear(); await store.getState().unlock(password); });
afterEach(async () => { await store.getState().lock(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('restores SVG and GIF outputs, animation settings and manual prompts from the encrypted vault', async () => {
  const svg = task('svg'), gif = task('gif');
  svg.draft.output = { format: 'svg' };
  svg.draft.result = generatedImageFromBase64(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h10v10z"/></svg>').toString('base64'));
  gif.draft.output = { format: 'gif', frameCount: 12, frameDurationMs: 100, autoSize: true };
  gif.draft.animation = { action: 'float', motion: 'slow', loop: 'seamless' };
  gif.draft.finalPrompt = 'custom animation prompt';
  gif.draft.result = generatedImageFromBase64('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7');
  await store.getState().saveImageTask(svg); await store.getState().saveImageTask(gif);
  await store.getState().lock();
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain('custom animation prompt');
  await store.getState().unlock(password);
  expect(store.getState().imageTasks.find(value => value.id === 'svg')).toEqual(svg);
  expect(store.getState().imageTasks.find(value => value.id === 'gif')).toEqual(gif);
});

it('persists independent task geometry, edits and deletion across encrypted reload', async () => {
  const first = task('first'), second = task('second');
  await store.getState().saveImageTask(first); await store.getState().saveImageTask(second);
  await store.getState().saveImageTask({ ...first, draft: { ...first.draft, prompt: 'updated first' } });
  expect(store.getState().imageTasks.find(t => t.id === second.id)).toEqual(second);
  await store.getState().lock(); expect(store.getState().imageTasks).toEqual([]);
  expect(localStorage.getItem(VAULT_STORAGE_KEY)).not.toContain('updated first');
  await store.getState().unlock(password);
  expect(store.getState().imageTasks.find(t => t.id === first.id)?.draft.prompt).toBe('updated first');
  await store.getState().removeImageTask(first.id);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().imageTasks).toEqual([second]);
});

it('migrates the legacy single draft without deleting its shapes or creating duplicate image data', async () => {
  const first = task('migrated');
  await store.getState().saveImageDraft(first.draft);
  await store.getState().saveImageTask(first, true);
  expect(store.getState().imageDraft).toBeNull();
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().imageTasks).toEqual([first]); expect(store.getState().imageDraft).toBeNull();
});

it('rolls back a failed encrypted task save and leaves other tasks intact', async () => {
  const first = task('saved'); await store.getState().saveImageTask(first);
  vi.spyOn(PrivateVault.prototype, 'save').mockRejectedValueOnce(new Error('synthetic disk failure'));
  await expect(store.getState().saveImageTask(task('failed'))).rejects.toThrow('保存失败');
  expect(store.getState().imageTasks).toEqual([first]);
});

it('flushes the latest debounced editor draft on immediate lock', async () => {
  const latest = task('just-edited');
  store.getState().queueImageTask(latest);
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().imageTasks).toEqual([latest]);
});

it('does not resurrect a deleted task from pending autosave', async () => {
  const first = task('deleted'); await store.getState().saveImageTask(first);
  store.getState().queueImageTask(first); await store.getState().removeImageTask(first.id);
  await store.getState().flushImageTask();
  expect(store.getState().imageTasks).toEqual([]);
});

it('rejects a 51st task and rolls back failed deletion', async () => {
  const tasks = Array.from({ length: 50 }, (_, index) => task(`task-${index}`));
  store.setState({ imageTasks: tasks });
  await expect(store.getState().saveImageTask(task('overflow'))).rejects.toThrow('50');
  vi.spyOn(PrivateVault.prototype, 'save').mockRejectedValueOnce(new Error('synthetic disk failure'));
  await expect(store.getState().removeImageTask(tasks[0].id)).rejects.toThrow('保存失败');
  expect(store.getState().imageTasks).toEqual(tasks);
});

it('counts images across every task before admitting more materials', async () => {
  vi.spyOn(PrivateVault.prototype, 'save').mockResolvedValue(undefined);
  const bytes = new Uint8Array(1_500_000); bytes.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);
  const image = { name: 'synthetic.png', mimeType: 'image/png' as const, dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`, bytes: bytes.length };
  const withImage = (id: string, variant: number) => {
    bytes[10] = variant;
    const value = task(id);
    value.draft.result = { ...image, dataUrl: 'data:image/png;base64,' + Buffer.from(bytes).toString('base64') };
    return value;
  };
  // Synthetic existing accounting at the boundary, without allocating 128 MB
  // in every ordinary store test. The new image still receives full validation.
  store.setState({ conversations: [{ id: 'budget', profileId: '', title: '', updatedAt: new Date().toISOString(), messages: [{ id: 'budget', role: 'user', content: '', createdAt: new Date().toISOString(), images: [{ ...image, bytes: MAX_VAULT_IMAGE_BYTES - image.bytes * 5 }] }] }] });
  for (let i = 0; i < 5; i++) await store.getState().saveImageTask(withImage(`image-${i}`, i + 1));
  await store.getState().saveImageTask(withImage('duplicate', 1));
  await expect(store.getState().saveImageTask(withImage('overflow', 6))).rejects.toThrow('128 MiB');
  expect(store.getState().imageTasks).toHaveLength(6);
});


it('finishes on the original task after switching, preserves versions and fences lock', async () => {
  const a = task('a'), b = task('b');
  const img = generatedImageFromBase64('iVBORw0KGgo=');
  await store.getState().saveImageTask(a);
  function deferredImage() {
    let resolve!: (img: ReturnType<typeof generatedImageFromBase64>) => void;
    const promise = new Promise<typeof img>(done => { resolve = done; });
    return { promise, resolve };
  }
  const deferred = deferredImage();
  const first = runStudioImage('a', 'request A', 'primary', () => deferred.promise);
  await store.getState().saveImageTask(b);
  deferred.resolve(img); await first;
  expect(store.getState().imageTasks.find(t => t.id === 'b')).toEqual(b);
  await runStudioImage('a', 'request B', 'primary', async () => img);
  await store.getState().saveImageTask({ ...a, name: 'renamed' });
  const saved = store.getState().imageTasks.find(t => t.id === 'a');
  expect(saved?.receipt?.prompt).toBe('request B');
  expect(saved?.versions?.[0].prompt).toBe('request A');
  const next = deferredImage();
  const pending = runStudioImage('b', 'request C', 'main', () => next.promise);
  await store.getState().lock(); await store.getState().unlock(password);
  next.resolve(img); await pending;
  expect(store.getState().imageTasks.find(t => t.id === 'b')).toEqual(b);
});

it('exports a pending edit without losing the completed result shared across encrypted projects', async () => {
  const { importVaultBackup } = await import('@/services/vaultBackup');
  const { Blob: NativeBlob } = await import('node:buffer');
  vi.stubGlobal('Blob', NativeBlob);
  const image = { ...generatedImageFromBase64('iVBORw0KGgo='), mimeType: 'image/png' as const };
  const saved = task('pending');
  const receipt = { prompt: 'original', model: 'model', createdAt: saved.updatedAt };
  await store.getState().saveImageTask({ ...saved, receipt, draft: { ...saved.draft, result: image } });
  for (const id of ['web-a', 'web-b']) store.getState().updateProject(id, { id, kind: 'web', title: id, updatedAt: saved.updatedAt, images: [image], content: JSON.stringify({ text: id }) });
  store.getState().queueImageTask({ ...saved, name: 'edited' });
  const { file } = await store.getState().exportWorkbenchBackup(password, false);
  const { data } = await importVaultBackup(file, password);
  expect(data.imageTasks?.[0]).toMatchObject({ name: 'edited', receipt, draft: { result: image } });
  expect(vaultImageBytes(data)).toBe(image.bytes);
  await store.getState().lock(); expect(store.getState().editorProjects).toEqual([]);
  await store.getState().unlock(password);
  expect(store.getState().editorProjects).toEqual(data.editorProjects);
  expect(store.getState().editorProjects.map(p => p.images[0])).toEqual([image, image]);
});

function resultSet(count: number, start = 1) {
  return Array.from({ length: count }, (_, index) => generatedImageFromBase64(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, start + index]).toString('base64'), 'same-name.png'));
}

it('preserves both complete batches through pending edits, encrypted reload and a portable backup', async () => {
  const { importVaultBackup } = await import('@/services/vaultBackup');
  const { Blob: NativeBlob } = await import('node:buffer');
  vi.stubGlobal('Blob', NativeBlob);
  const a = task('multi'), first = resultSet(8), next = resultSet(3, 8);
  await store.getState().saveImageTask(a);
  await runStudioImage(a.id, 'old prompt', 'model', async () => imageBatch(first));
  await runStudioImage(a.id, 'new prompt', 'primary', async (_, report) => { report('actual'); return imageBatch(next); });
  store.getState().queueImageTask({ ...a, name: 'changed' });
  const { file } = await store.getState().exportWorkbenchBackup(password, false);
  const { data } = await importVaultBackup(file, password);
  expect(vaultImageBytes(data)).toBe(10 * 9); // One original appears in both generations.
  expect(data.imageTasks?.[0]).toMatchObject({ name: 'changed', receipt: { model: 'actual', prompt: 'new prompt' } });
  await store.getState().lock(); await store.getState().unlock(password);
  const saved = store.getState().imageTasks[0];
  expect(saved).toEqual(data.imageTasks?.[0]);
  expect(batchImages(saved.draft.result, saved.receipt)).toEqual(next);
  const v = saved.versions![0];
  expect(batchImages(v.image, v)).toEqual(first);
  expect(v.prompt).toBe('old prompt');
  expect(studioPictures([saved]).map(p => p.image)).toEqual([...next, ...first]);
  const edited = removeStudioResult(removeStudioResult(saved, 1, 0), 0, 0);
  await store.getState().saveImageTask(edited, false, true);
  await store.getState().saveImageTask({ ...saved, name: 'stale editor' });
  const after = store.getState().imageTasks[0];
  expect(studioPictures([after]).map(p => p.image)).toEqual([...next.slice(1), ...first.slice(1)]);
  expect(() => validateImageTasks([{ ...after, receipt: { ...after.receipt, additionalImages: first } }])).toThrow('最多保存 8');
  expect(() => validateImageTasks([{ ...after, versions: [{ ...v, additionalImages: [{ ...first[0], bytes: 1 }] }] }])).toThrow();
  expect(() => validateImageTasks([{ ...after, draft: a.draft }])).toThrow();
});

it('keeps an over-budget batch available, protects it against replacement and retries local save only', async () => {
  const a = task('space'), images = resultSet(3);
  await store.getState().saveImageTask(a);
  // Leave room for just two images. Avoid allocating a full vault in a unit test.
  store.setState({ conversations: [{ id: 'full', profileId: '', title: '', updatedAt: a.updatedAt, messages: [
    { id: 'img', role: 'user', content: '', createdAt: a.updatedAt, images: [
      { ...resultSet(1, 100)[0], mimeType: 'image/png', bytes: MAX_VAULT_IMAGE_BYTES - 18 },
    ] },
  ] }] });
  const generate = vi.fn(async () => imageBatch(images));
  await runStudioImage(a.id, 'first request', 'model', generate);
  const pending = useImageJobs.getState()[a.id];
  expect(pending.message).toContain('128 MiB');
  expect(pending.unsaved?.images).toEqual(images);
  expect(store.getState().imageTasks[0]).toEqual(a);
  await runStudioImage(a.id, 'do not send', 'other', generate);
  expect(generate).toHaveBeenCalledOnce();
  discardStudioImages(a.id, 1);
  expect(useImageJobs.getState()[a.id].unsaved?.images).toEqual([images[0], images[2]]);
  store.setState({ conversations: [] });
  await Promise.all([saveStudioImages(a.id), saveStudioImages(a.id)]);
  expect(useImageJobs.getState()[a.id].unsaved).toBeUndefined();
  expect(store.getState().imageTasks[0]).toMatchObject({ draft: { result: images[0] }, versions: [],
    receipt: { additionalImages: [images[2]], prompt: 'first request', createdAt: pending.unsaved?.createdAt } });
  expect(generate).toHaveBeenCalledOnce();
});

it('survives a failed encrypted write without damaging the previously saved batch or retaining plaintext after lock', async () => {
  const a = task('failure'), old = resultSet(2), next = resultSet(4, 3);
  await store.getState().saveImageTask(a);
  await runStudioImage(a.id, 'request', 'main', async () => imageBatch(old));
  vi.spyOn(PrivateVault.prototype, 'save').mockRejectedValueOnce(new Error('disk'));
  await runStudioImage(a.id, 'new', 'main', async () => imageBatch(next));
  expect(useImageJobs.getState()[a.id].unsaved?.images).toEqual(next);
  expect(studioPictures(store.getState().imageTasks).map(p => p.image)).toEqual(old);
  await store.getState().lock();
  expect(useImageJobs.getState()).toEqual({});
  await store.getState().unlock(password);
  expect(studioPictures(store.getState().imageTasks).map(p => p.image)).toEqual(old);
});

it('keeps an interruption marker across lock, cleared only once a new result is safely stored', async () => {
  const a = task('interrupted');
  const info = { request: { connection: 'c'.repeat(64), size: '3840x2160', format: 'png' as const, references: 1 } };
  await store.getState().saveImageTask(a);
  let release!: () => void;
  const wait = new Promise<void>(ready => { release = ready; });
  const generate = vi.fn(async () => { await wait; return resultSet(1)[0]; });
  const inFlight = runStudioImage(a.id, 'test', 'model', generate, Promise.resolve(info));
  await vi.waitFor(() => expect(generate).toHaveBeenCalledOnce());
  store.getState().queueImageTask({ ...a, name: 'new name' });
  await store.getState().lock(); await store.getState().unlock(password);
  release(); await inFlight;
  const interrupted = store.getState().imageTasks[0];
  expect(interrupted.pendingSince).toBeTruthy();
  expect(interrupted.name).toBe('new name');
  expect(interrupted.draft.result).toBeUndefined();
  await runStudioImage(a.id, 'retry', 'model', generate, Promise.resolve(info));
  await store.getState().lock(); await store.getState().unlock(password);
  expect(store.getState().imageTasks[0].pendingSince).toBeUndefined();
  expect(store.getState().imageTasks[0].receipt?.request).toEqual(info.request);
});
