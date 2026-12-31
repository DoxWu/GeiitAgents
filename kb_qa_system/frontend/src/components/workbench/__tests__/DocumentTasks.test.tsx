import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskRun } from '@/types/workbench';
import { DocumentTasks } from '../DocumentTasks';

const { state } = vi.hoisted(() => ({ state: {
  taskRuns: [] as TaskRun[], artifacts: [], toolRuns: [], generationPreviews: {}, unlocked: true,
  profiles: [{ id: 'local', name: '本机模型', mode: 'local', model: 'test', baseUrl: 'http://localhost:1234/v1' }],
  standaloneVision: null as null | { userId: number; visionModel: string },
  accountModel: null as null | { model: string; userId: number; visionModel: string }, startDocumentTask: vi.fn(), removeTask: vi.fn(), updateProject: vi.fn(),
} }));
vi.mock('@/store/workbenchStore', () => ({ ACCOUNT_MODEL_ID: '$account', useWorkbenchStore: Object.assign(() => state, { getState: () => state }) }));
vi.mock('@/hooks/useWorkbenchFence', () => ({ useWorkbenchFence: () => () => () => state.unlocked }));
vi.mock('../DocumentArtifact', () => ({ DocumentArtifact: () => <p>已保存成果</p> }));
vi.mock('../ReferenceLibrary', () => ({ ReferenceLibrary: () => <div>参考资料库</div> }));
vi.mock('../PptxDesigner', () => ({ PptxDesigner: ({ sourceTask }: { sourceTask?: TaskRun }) => <section aria-label="PPT 页面设计器">{sourceTask ? `恢复设计：${sourceTask.title}` : '新演示文稿设计'}</section> }));
const task = (patch: Partial<TaskRun> = {}): TaskRun => ({ id: 'doc-1', type: 'document.generate-markdown', title: '项目报告', instruction: '整理本周进展', status: 'succeeded', profileId: 'local', createdAt: '2026-11-05T01:00:00Z', updatedAt: '2026-11-05T01:00:00Z', toolRunIds: [], artifactIds: [], outputFormat: 'docx', ...patch });
beforeEach(() => { state.accountModel = null; state.standaloneVision = null; state.taskRuns = [task()]; state.startDocumentTask.mockReset(); state.updateProject.mockReset(); });
afterEach(cleanup);

it('selects the end of an oversized source without adding the whole file to a task or draft', async () => {
  state.accountModel = { userId: 1, model: 'text-model', visionModel: '' };
  state.taskRuns = [task({ profileId: '$account', sourceContent: '旧内容', sourceName: 'old.txt' })];
  state.startDocumentTask.mockResolvedValue('done');
  const file = new File(['fixture'], 'handbook.txt');
  Object.defineProperty(file, 'arrayBuffer', { value: async () => new TextEncoder().encode('不相关内容' + 'x'.repeat(120000) + '\n\n最后答案').buffer });
  const user = userEvent.setup(); render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '复用输入新建' }));
  const consent = screen.getByLabelText(/我允许本次/);
  await user.click(consent);
  const pick = () => fireEvent.change(screen.getByLabelText('选择任务参考文件'), { target: { files: [file] } });
  pick();
  await user.click(await screen.findByRole('button', { name: '取消选材' }));
  const source = screen.getByLabelText('参考材料（可选）');
  expect(source).toHaveValue('旧内容');
  expect(consent).not.toBeChecked();
  pick();
  const search = await screen.findByLabelText('在当前材料中查找');
  expect(consent).toBeDisabled();
  fireEvent.change(search, { target: { value: '最后答案' } });
  fireEvent.keyDown(search, { key: 'Enter' });
  expect(state.startDocumentTask).not.toHaveBeenCalled();
  expect(source).toHaveValue('旧内容');
  await user.click(screen.getByRole('button', { name: '将片段用于任务' }));
  expect((source as HTMLTextAreaElement).value).toContain('最后答案');
  expect((source as HTMLTextAreaElement).value).toContain('handbook.txt · 第 1–2 段');
  expect(JSON.stringify(state.updateProject.mock.calls)).not.toContain('不相关内容');
  expect(consent).not.toBeChecked();
  await user.click(consent); await user.click(screen.getByRole('button', { name: '开始生成' }));
  expect(state.startDocumentTask).toHaveBeenCalledWith('$account', expect.objectContaining({
    sourceContent: expect.stringContaining('最后答案'), sourceName: 'handbook.txt',
  }), true);
  expect(JSON.stringify(state.startDocumentTask.mock.calls)).not.toContain('不相关内容');
});

it('pins creation before history and separates the new form from task details', async () => {
  const user = userEvent.setup(); render(<DocumentTasks />);
  const sidebar = within(screen.getByRole('complementary', { name: '文档任务列表' }));
  expect(sidebar.getAllByRole('button')[0]).toHaveTextContent('新建文档任务');
  expect(screen.getByRole('region', { name: '任务详情' })).toBeVisible();
  expect(screen.queryByRole('button', { name: '开始生成' })).not.toBeInTheDocument();
  await user.click(sidebar.getByRole('button', { name: '新建文档任务' }));
  expect(screen.getByRole('heading', { name: '新建文档任务' })).toBeVisible();
  expect(screen.queryByRole('region', { name: '任务详情' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '开始生成' })).toBeVisible();
  await user.click(sidebar.getByRole('button', { name: /项目报告/ }));
  expect(screen.getByRole('heading', { name: '文档任务详情' })).toBeVisible();
  expect(screen.queryByRole('button', { name: '开始生成' })).not.toBeInTheDocument();
});
it('reuses history in a new form with its format and can clear it for a fresh task', async () => {
  state.taskRuns = [task({ outputFormat: 'xlsx' })];
  const user = userEvent.setup(); render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '复用输入新建' }));
  expect(screen.getByLabelText('文档标题')).toHaveValue('项目报告');
  expect(screen.getByLabelText('生成要求')).toHaveValue('整理本周进展');
  expect(screen.getByRole('combobox', { name: '输出文件类型' })).toHaveValue('xlsx');
  expect(screen.queryByRole('region', { name: '任务详情' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '新建文档任务' }));
  expect(screen.getByLabelText('文档标题')).toHaveValue('');
  expect(screen.getByLabelText('生成要求')).toHaveValue('');
});
it('requests fresh consent when switching to the account vision model or returning to text', async () => {
  state.accountModel = { userId: 1, model: 'text-model', visionModel: 'image-reader' };
  const img = { name: 'photo.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,iVBORw0KGgo=', bytes: 8 };
  state.taskRuns = [task({ profileId: '$account', referenceImages: [img] })];
  const user = userEvent.setup(); render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '复用输入新建' }));
  const vision = screen.getByLabelText(/使用账号视觉模型 · image-reader/);
  const consent = screen.getByLabelText(/我允许本次/);
  expect(vision).not.toBeChecked();
  await user.click(consent); await user.click(vision);
  expect(consent).not.toBeChecked();
  expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled();
  await user.click(consent); await user.click(screen.getByLabelText(/仅发送文字和素材清单/));
  expect(consent).not.toBeChecked();
  expect(screen.queryByLabelText(/使用账号视觉模型/)).toBeNull();
  expect(state.startDocumentTask).not.toHaveBeenCalled();
});
it('does not send or silently switch to a personal model when a vision-only account loses its last image', async () => {
  state.standaloneVision = { userId: 1, visionModel: 'picture-only' };
  const img = { name: 'photo.png', mimeType: 'image/png' as const, dataUrl: 'data:image/png;base64,iVBORw0KGgo=', bytes: 8 };
  state.taskRuns = [task({ profileId: '$account', referenceImages: [img] })];
  const user = userEvent.setup(); render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '复用输入新建' }));
  expect(screen.getByLabelText('文档生成模型')).toHaveDisplayValue(/picture-only/);
  await user.click(screen.getByLabelText(/我允许本次/));
  expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled();
  const textOnly = screen.getByLabelText(/仅发送文字和素材清单/);
  await user.click(textOnly);
  expect(screen.getByText(/账号视觉模型需要图片/)).toBeVisible();
  expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled();
  await user.click(textOnly);
  expect(screen.getByLabelText(/我允许本次/)).not.toBeChecked();
  expect(state.startDocumentTask).not.toHaveBeenCalled();
});
it('keeps PPT creation and saved designs within the common document task list', async () => {
  state.taskRuns = [task({ sourceName: 'pptx-layout.json' })];
  const user = userEvent.setup(); render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '继续编辑与导出 PPTX' }));
  expect(await screen.findByRole('region', { name: 'PPT 页面设计器' })).toHaveTextContent('恢复设计：项目报告');
  expect(screen.getByRole('combobox', { name: '输出文件类型' })).toHaveValue('pptx');
  expect(screen.getByRole('complementary', { name: '文档任务列表' })).toBeVisible();
  expect(screen.queryByRole('button', { name: '开始生成' })).not.toBeInTheDocument();
});
it('does not switch away from a new task when an older generation finishes', async () => {
  let finish!: (id: string) => void;
  state.startDocumentTask.mockImplementation(() => new Promise(resolve => { state.taskRuns.unshift(task({ id: 'running', title: '新报告', status: 'running' })); finish = resolve; }));
  const user = userEvent.setup(); const view = render(<DocumentTasks />);
  await user.click(screen.getByRole('button', { name: '新建文档任务' }));
  fireEvent.change(screen.getByLabelText('文档标题'), { target: { value: '新报告' } });
  fireEvent.change(screen.getByLabelText('生成要求'), { target: { value: '整理内容' } });
  await user.click(screen.getByRole('button', { name: '开始生成' }));
  view.rerender(<DocumentTasks />);
  expect(screen.getByRole('region', { name: '任务详情' })).toHaveTextContent('新报告');
  await user.click(screen.getByRole('button', { name: '新建文档任务' }));
  await act(async () => finish('running'));
  expect(screen.getByRole('heading', { name: '新建文档任务' })).toBeVisible();
  expect(screen.queryByRole('region', { name: '任务详情' })).not.toBeInTheDocument();
});
