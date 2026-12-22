import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LocalKnowledgePage from '../LocalKnowledgePage';
import { DEFAULT_PROFILE, fingerprint, type LocalIndex } from '@/localKnowledge/core';
const mock = vi.hoisted(() => ({ init: vi.fn(), plan: vi.fn(), embed: vi.fn(), step: vi.fn(), pending: vi.fn(), query: vi.fn(), stop: vi.fn(), create: vi.fn(), load: vi.fn(), commit: vi.fn(), read: vi.fn() }));
vi.mock('@/localKnowledge/documentImport', () => ({ readLocalDocument: mock.read }));
vi.mock('@/localKnowledge/client', () => ({ LocalEmbeddingClient: class {
  constructor() { mock.create(); }
  init = mock.init; plan = mock.plan; embed = mock.embed; query = mock.query; stop = mock.stop;
} }));
vi.mock('@/localKnowledge/storage', () => ({ loadIndex: mock.load, commitIndex: mock.commit, commitStep: mock.step, loadJob: mock.pending, MODEL_CACHE: 'test-models', SESSION_LOCK: 'test-lock' }));
const original: LocalIndex = { version: 1, revision: 'old', profile: DEFAULT_PROFILE, fingerprint: fingerprint(DEFAULT_PROFILE),
  documents: [{ id: 'doc', name: 'private.txt', text: 'private content', bytes: 15 }], chunks: [], updatedAt: '' };
function mount() { return render(<MemoryRouter><LocalKnowledgePage /></MemoryRouter>); }
async function enable() { const button = screen.getByRole('button', { name: '启用模型 / 按配置重建' }); await waitFor(() => expect(button).toBeEnabled()); fireEvent.click(button); }
beforeEach(() => {
  vi.clearAllMocks(); mock.load.mockResolvedValue(null); mock.init.mockResolvedValue(undefined); mock.commit.mockResolvedValue(undefined);
  mock.pending.mockResolvedValue(null); mock.step.mockResolvedValue(undefined);
  mock.plan.mockImplementation(async (text: string) => [text.length]);
  mock.embed.mockImplementation(async (texts: string[]) => texts.map(() => [1, ...Array(383).fill(0)]));
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: vi.fn(async (_name, _options, callback) => callback({ name: 'test' })) } });
});
afterEach(cleanup);
describe('local knowledge opt-in UI', () => {
  it('does not start a model before an explicit click and keeps cloud navigation separate', async () => {
    mount(); await waitFor(() => expect(screen.getByRole('button', { name: '启用模型 / 按配置重建' })).toBeEnabled());
    expect(mock.create).not.toHaveBeenCalled(); expect(mock.init).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: '云端知识库 ↗' })).toHaveAttribute('href', '/documents');
    await enable(); await waitFor(() => expect(mock.init).toHaveBeenCalledWith(DEFAULT_PROFILE));
    expect(await screen.findByText('本地 CPU 模型已就绪')).toBeInTheDocument();
  });
  it('limits local retrieval to checked files and clears stale results when scope changes', async () => {
    const profile = DEFAULT_PROFILE;
    const first = Array(profile.dimensions).fill(0); first[0] = 1;
    const second = Array(profile.dimensions).fill(0); second[1] = 1;
    const scoped: LocalIndex = { ...original, profile, fingerprint: fingerprint(profile),
      documents: [{ id: 'a', name: 'a.txt', text: 'first', bytes: 5 }, { id: 'b', name: 'b.txt', text: 'second', bytes: 6 }],
      chunks: [{ documentId: 'a', start: 0, end: 5, text: 'first', vector: first },
        { documentId: 'b', start: 0, end: 6, text: 'second', vector: second }] };
    mock.load.mockResolvedValue(scoped); mock.query.mockResolvedValue(first);
    mount(); await enable(); await screen.findByText('本地 CPU 模型已就绪');
    fireEvent.click(screen.getByText(/检索文件范围/));
    fireEvent.click(screen.getByRole('checkbox', { name: 'a.txt' }));
    fireEvent.change(screen.getByLabelText('本地检索问题'), { target: { value: 'question' } });
    fireEvent.click(screen.getByRole('button', { name: '本地检索' }));
    await screen.findByText('检索完成，片段未发送给聊天模型');
    expect([...document.querySelectorAll('.lk-search > article.lk-hit strong')].map(element => element.textContent)).toEqual(['1. b.txt']);
    fireEvent.click(screen.getByRole('checkbox', { name: 'a.txt' }));
    expect(document.querySelectorAll('.lk-search > article.lk-hit')).toHaveLength(0);
  });
  it('ignores a late initialization completion after cancellation', async () => {
    let finish!: () => void;
    mock.init.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    mount(); await enable();
    await waitFor(() => expect(mock.create).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: '取消并关闭模型' })); finish();
    await waitFor(() => expect(mock.stop).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: '选择文件并建立索引' })).toBeDisabled();
    expect(mock.commit).not.toHaveBeenCalled();
  });
  it('preserves old index when a model rebuild fails', async () => {
    mock.load.mockResolvedValue(original); mock.embed.mockRejectedValueOnce(new Error('模型不兼容'));
    mount(); await waitFor(() => expect(screen.getByTitle('private.txt')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '自定义兼容 ONNX 模型' }));
    fireEvent.change(screen.getByLabelText('本地向量模型配置（JSON）'), { target: { value: JSON.stringify({ ...DEFAULT_PROFILE, pooling: 'cls' }) } });
    await enable();
    expect(await screen.findByRole('alert')).toHaveTextContent('模型不兼容');
    expect(mock.commit).not.toHaveBeenCalled(); expect(screen.getByTitle('private.txt')).toBeInTheDocument();
  });
  it('can search the old model and resume a saved rebuild without racing the session lock', async () => {
    const profile = { ...DEFAULT_PROFILE, queryPrefix: 'new: ' };
    mock.load.mockResolvedValue(original);
    mock.pending.mockResolvedValue({ version: 1, base: 'old', revision: 'checkpoint', kind: 'rebuild',
      profile, fingerprint: fingerprint(profile), published: 0, skipped: [], vectors: [],
      entries: [{ document: original.documents[0], ends: [15] }] });
    const request = vi.fn(async (_name, _options, callback) => callback(request.mock.calls.length === 1 ? { name: 'session' } : null));
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: '启用原模型检索' }));
    await screen.findByText('本地 CPU 模型已就绪');
    fireEvent.click(screen.getByRole('button', { name: '启用模型并继续重建' }));
    await screen.findByText('重建完成，已切换到新索引');
    expect(mock.init.mock.calls.map(([p]) => p.queryPrefix)).toEqual([DEFAULT_PROFILE.queryPrefix, 'new: ']);
    expect(mock.step.mock.calls[0][2].index.profile).toEqual(profile);
    expect(mock.read).not.toHaveBeenCalled(); expect(mock.plan).not.toHaveBeenCalled();
  });
  it('atomically switches only after successful rebuild', async () => {
    mock.load.mockResolvedValue(original);
    mount(); await waitFor(() => expect(screen.getByTitle('private.txt')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: '自定义兼容 ONNX 模型' }));
    fireEvent.change(screen.getByLabelText('本地向量模型配置（JSON）'), { target: { value: JSON.stringify({ ...DEFAULT_PROFILE, queryPrefix: '' }) } });
    await enable(); await screen.findByText('重建完成，已切换到新索引');
    expect(mock.step.mock.calls[0][2]).not.toHaveProperty('index');
    expect(mock.step.mock.calls[1][2]).toMatchObject({ job: null, index: { documents: original.documents, profile: { queryPrefix: '' } } });
  });
  it('imports by extracted text size and retains omission warnings after reload', async () => {
    mock.load.mockResolvedValue(original); mount(); await enable();
    await screen.findByText('本地 CPU 模型已就绪');
    const doc = { id: 'pdf', name: '报销.pdf', text: '报销需发票', bytes: 15, importWarnings: ['图片不会保留'] };
    mock.read.mockResolvedValue(doc);
    fireEvent.change(screen.getByLabelText('选择本地文档'), { target: { files: [{ name: '报销.pdf', size: 10_000_000 }, { name: '另一份.pdf', size: 10_000_000 }] } });
    fireEvent.click(await screen.findByRole('button', { name: '开始建立索引' }));
    await screen.findByText(/导入完成/);
    expect(mock.step.mock.calls[1][2].index.documents).toHaveLength(2);
    expect(screen.getByText('图片不会保留')).toBeInTheDocument();
    cleanup(); mock.load.mockResolvedValue({ ...original, documents: [doc] }); mount();
    expect(await screen.findByText('图片不会保留')).toBeInTheDocument();
    expect(mock.init).toHaveBeenCalledTimes(1);
  });
  it('keeps the original and commits valid documents when a later file fails to parse', async () => {
    mock.load.mockResolvedValue(original); mount(); await enable(); await screen.findByText('本地 CPU 模型已就绪');
    const ok = { ...original.documents[0], id: 'new', name: 'ok.txt' };
    mock.read.mockResolvedValueOnce(ok).mockRejectedValueOnce(new Error('PDF 受密码保护'));
    fireEvent.change(screen.getByLabelText('选择本地文档'), { target: { files: [new File(['x'], 'ok.txt'), new File(['x'], 'locked.pdf')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('locked.pdf：PDF 受密码保护');
    expect(mock.embed).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: '开始建立索引' }));
    await screen.findByText(/导入完成/);
    expect(mock.step.mock.calls[1][2].index.documents).toHaveLength(2);
    expect(await screen.findByTitle('ok.txt')).toBeInTheDocument();
    expect(screen.getByTitle('private.txt')).toBeInTheDocument();
  });
  it('stops a cancelled batch before the next file and ignores late parser completion', async () => {
    mock.load.mockResolvedValue(original); mount(); await enable(); await screen.findByText('本地 CPU 模型已就绪');
    let finish!: (value: typeof original.documents[0]) => void;
    mock.read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText('选择本地文档'), { target: { files: [new File(['x'], 'a.pdf'), new File(['x'], 'b.pdf')] } });
    await waitFor(() => expect(mock.read).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '取消并关闭模型' })); finish(original.documents[0]);
    await waitFor(() => expect(mock.stop).toHaveBeenCalled());
    expect(mock.read).toHaveBeenCalledTimes(1); expect(mock.embed).not.toHaveBeenCalled(); expect(mock.commit).not.toHaveBeenCalled();
  });
  it('rejects excessive extracted text before starting the index build', async () => {
    const documents = Array.from({ length: 5 }, (_, n) => ({ ...original.documents[0], id: `d${n}`, bytes: 2 * 1024 * 1024 }));
    mock.load.mockResolvedValue({ ...original, documents }); mount(); await enable(); await screen.findByText('本地 CPU 模型已就绪');
    mock.read.mockResolvedValue({ id: 'new', name: 'new.pdf', text: 'extra', bytes: 5 });
    fireEvent.change(screen.getByLabelText('选择本地文档'), { target: { files: [new File(['x'], 'new.pdf')] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('提取文本合计超过 10 MiB');
    expect(mock.embed).not.toHaveBeenCalled(); expect(mock.commit).not.toHaveBeenCalled();
  });
});
