import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OfficeToolTasks } from '../OfficeToolTasks';
import { useWorkbenchStore as store } from '@/store/workbenchStore';
import { useAuthStore } from '@/store/authStore';
import { parseFirstXlsxSheet } from '@/officeTasks/xlsx';
vi.mock('@/officeTasks/xlsx', () => ({ parseFirstXlsxSheet: vi.fn() }));
import { importDocxReference } from '@/officeTasks/docxImport';
vi.mock('@/officeTasks/docxImport', () => ({ importDocxReference: vi.fn() }));
import { importPptxReference } from '@/officeTasks/pptxImport';
vi.mock('@/officeTasks/pptxImport', () => ({ importPptxReference: vi.fn() }));
import { importPdfReference } from '@/officeTasks/pdfImport';
vi.mock('@/officeTasks/pdfImport', () => ({ importPdfReference: vi.fn() }));

vi.mock('@/store/workbenchStore', async () => {
  const { create } = await import('zustand');
  return { ACCOUNT_MODEL_ID: 'account', useWorkbenchStore: create(() => ({ profiles: [], accountModel: null, taskRuns: [], toolRuns: [], artifacts: [], storageError: null,
    startOfficeToolTask: vi.fn(), resumeOfficeToolTask: vi.fn(), cancelTask: vi.fn(), removeTask: vi.fn(), retryStorage: vi.fn() })) };
});
vi.mock('@/store/authStore', async () => {
  const { create } = await import('zustand');
  return { useAuthStore: create(() => ({ user: null, isAuthenticated: false })) };
});
beforeEach(() => {
  vi.resetAllMocks();
  store.setState({ unlocked: true, profiles: [{ id: 'cloud', name: 'Cloud', model: 'fixture', mode: 'relay', baseUrl: 'https://models.example/v1', hasKey: true }], accountModel: null, taskRuns: [], toolRuns: [], artifacts: [], storageError: null });
  useAuthStore.setState({ user: null, isAuthenticated: false });
  vi.mocked(store.getState().startOfficeToolTask).mockResolvedValue('new-task');
  vi.mocked(importDocxReference).mockResolvedValue({ markdown: '# DOCX 正文', warnings: ['图片未提取。'] });
  vi.mocked(importPptxReference).mockResolvedValue({ markdown: '## 幻灯片 1\n\nPPTX 正文', warnings: ['图表数据未提取。'], starts: [0] });
  vi.mocked(importPdfReference).mockResolvedValue({ markdown: '## 第 1 页\n\nPDF 正文', warnings: ['PDF 仅提取可选中的文字。'], starts: [0] });
});
afterEach(cleanup);
it('imports the first XLSX sheet locally, clears consent and preserves input on failure', async () => {
  vi.mocked(parseFirstXlsxSheet).mockResolvedValue({ csv: '月份,销量\n一月,12', sheetName: '销量' });
  const file = new File(['fixture'], 'sales.xlsx'); Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(7) });
  render(<OfficeToolTasks />); fireEvent.click(screen.getByLabelText(/允许本次最多 6 轮请求/));
  const picker = screen.getByLabelText('导入任务 CSV / XLSX（CSV 400 KB，XLSX 2 MB）');
  await act(async () => fireEvent.change(picker, { target: { files: [file] } }));
  expect(screen.getByLabelText('任务 CSV（可选）')).toHaveValue('月份,销量\n一月,12'); expect(screen.getByText('工作表：销量')).toBeVisible();
  expect(screen.getByLabelText(/允许本次最多 6 轮请求/)).not.toBeChecked();
  expect(screen.getByLabelText('允许本次网络搜索')).not.toBeChecked();
  vi.mocked(parseFirstXlsxSheet).mockRejectedValue(new Error('公式不支持'));
  await act(async () => fireEvent.change(picker, { target: { files: [file] } }));
  expect(screen.getByRole('alert')).toHaveTextContent('公式不支持'); expect(screen.getByLabelText('任务 CSV（可选）')).toHaveValue('月份,销量\n一月,12');
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled();
});

it('requires fresh cloud consent after input or account changes and consumes it once', async () => {
  render(<OfficeToolTasks />);
  const start = screen.getByRole('button', { name: '开始多步骤任务' });
  const consent = screen.getByLabelText(/允许本次最多 6 轮请求/);
  const searchConsent = screen.getByLabelText('允许本次网络搜索');
  fireEvent.change(screen.getByLabelText('任务标题'), { target: { value: '报告' } });
  fireEvent.change(screen.getByLabelText('办公目标'), { target: { value: '写周报' } });
  expect(start).toBeDisabled();
  fireEvent.click(searchConsent); expect(start).toBeDisabled();
  fireEvent.click(consent); expect(start).toBeEnabled();
  fireEvent.change(screen.getByLabelText('参考材料（可选）'), { target: { value: '新材料' } });
  expect(start).toBeDisabled(); expect(searchConsent).not.toBeChecked();
  fireEvent.click(consent);
  act(() => useAuthStore.setState({ isAuthenticated: true, user: { id: 2 } as ReturnType<typeof useAuthStore.getState>['user'] }));
  expect(start).toBeDisabled();
  fireEvent.click(consent);
  act(() => store.setState({ profiles: [{ ...store.getState().profiles[0], baseUrl: 'https://changed.example/v1' }] }));
  expect(start).toBeDisabled();
  fireEvent.click(consent); fireEvent.click(searchConsent); await act(async () => fireEvent.click(start));
  expect(store.getState().startOfficeToolTask).toHaveBeenCalledWith('cloud', expect.objectContaining({ title: '报告', sourceContent: '新材料' }), true, true);
  expect(start).toBeDisabled();
});

it('imports DOCX text locally, surfaces extraction warnings and revokes cloud consent', async () => {
  const file = new File(['fixture'], 'weekly.docx'); Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(7) });
  render(<OfficeToolTasks />); fireEvent.click(screen.getByLabelText(/允许本次最多 6 轮请求/));
  fireEvent.change(screen.getByLabelText('导入参考文件（MD/TXT 2 MiB，DOCX 2 MB，PPTX 5 MB，PDF 10 MB）'), { target: { files: [file] } });
  await screen.findByText('图片未提取。');
  expect(importDocxReference).toHaveBeenCalled();
  expect(screen.getByLabelText('参考材料（可选）')).toHaveValue('# DOCX 正文');
  expect(screen.getByLabelText(/允许本次最多 6 轮请求/)).not.toBeChecked();
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled();
});

it('imports PPTX slide text locally, surfaces chart warnings and revokes cloud consent', async () => {
  const file = new File(['fixture'], 'slides.pptx'); Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(7) });
  render(<OfficeToolTasks />); fireEvent.click(screen.getByLabelText(/允许本次最多 6 轮请求/));
  fireEvent.change(screen.getByLabelText('导入参考文件（MD/TXT 2 MiB，DOCX 2 MB，PPTX 5 MB，PDF 10 MB）'), { target: { files: [file] } });
  await screen.findByText('图表数据未提取。');
  expect(importPptxReference).toHaveBeenCalled();
  expect(screen.getByLabelText('参考材料（可选）')).toHaveValue('## 幻灯片 1\n\nPPTX 正文');
  expect(screen.getByLabelText(/允许本次最多 6 轮请求/)).not.toBeChecked();
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled();
});

it('imports PDF selectable text locally and warns about unrecognized content', async () => {
  const file = new File(['fixture'], 'report.pdf'); Object.defineProperty(file, 'arrayBuffer', { value: async () => new ArrayBuffer(7) });
  render(<OfficeToolTasks />); fireEvent.click(screen.getByLabelText(/允许本次最多 6 轮请求/));
  fireEvent.change(screen.getByLabelText('导入参考文件（MD/TXT 2 MiB，DOCX 2 MB，PPTX 5 MB，PDF 10 MB）'), { target: { files: [file] } });
  await screen.findByText('PDF 仅提取可选中的文字。');
  expect(importPdfReference).toHaveBeenCalled();
  expect(screen.getByLabelText('参考材料（可选）')).toHaveValue('## 第 1 页\n\nPDF 正文');
  expect(screen.getByLabelText(/允许本次最多 6 轮请求/)).not.toBeChecked();
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled();
});

it.each(['edit', 'unmount'] as const)('ignores late file contents after %s', async reason => {
  let finish!: (buffer: ArrayBuffer) => void;
  const file = new File(['original'], 'report.md', { type: 'text/markdown' });
  Object.defineProperty(file, 'arrayBuffer', { value: () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }) });
  render(<OfficeToolTasks />);
  fireEvent.change(screen.getByLabelText('导入参考文件（MD/TXT 2 MiB，DOCX 2 MB，PPTX 5 MB，PDF 10 MB）'), { target: { files: [file] } });
  await waitFor(() => expect(finish).toBeDefined());
  if (reason === 'edit') fireEvent.change(screen.getByLabelText('参考材料（可选）'), { target: { value: '用户新输入' } });
  else cleanup();
  await act(async () => finish(new TextEncoder().encode('迟到的文件内容').buffer));
  if (reason === 'edit') expect(screen.getByLabelText('参考材料（可选）')).toHaveValue('用户新输入');
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled();
});

it('keeps resume consent separate from new tasks and clears it on connection changes, closing and submitting', async () => {
  const input = { title: '原任务', instruction: '写总结', sourceContent: '原始资料' };
  const now = new Date().toISOString();
  store.setState({ taskRuns: [{ ...input, type: 'office.tools', officeInput: input, id: 'old', status: 'interrupted', profileId: 'missing',
    createdAt: now, updatedAt: now, toolRunIds: [], artifactIds: [] }] });
  const page = render(<OfficeToolTasks />);
  fireEvent.click(screen.getByLabelText(/允许本次最多 6 轮请求/));
  fireEvent.click(screen.getByRole('button', { name: '从断点续跑' }));
  const submit = () => screen.getByRole('button', { name: '继续原任务' });
  expect(submit()).toBeDisabled();
  const choose = () => fireEvent.change(screen.getByLabelText('续跑模型'), { target: { value: 'cloud' } });
  choose(); expect(submit()).toBeDisabled();
  const cloud = () => screen.getByLabelText(/允许本次续跑发送/);
  const search = () => screen.getByLabelText(/允许本次续跑将搜索词/);
  fireEvent.click(cloud()); fireEvent.click(search());
  expect(submit()).toBeEnabled();
  act(() => store.setState({ profiles: [{ ...store.getState().profiles[0], model: 'changed' }] }));
  expect(submit()).toBeDisabled(); expect(search()).not.toBeChecked();
  fireEvent.click(cloud()); fireEvent.click(search()); fireEvent.click(screen.getByRole('button', { name: '收起续跑选项' }));
  fireEvent.click(screen.getByRole('button', { name: '从断点续跑' })); choose();
  expect(submit()).toBeDisabled(); expect(search()).not.toBeChecked();
  fireEvent.click(cloud()); await act(async () => fireEvent.click(submit()));
  expect(store.getState().resumeOfficeToolTask).toHaveBeenCalledWith('old', 'cloud', true, false);
  expect(store.getState().startOfficeToolTask).not.toHaveBeenCalled(); expect(cloud()).not.toBeChecked();
  fireEvent.click(cloud()); page.rerender(<OfficeToolTasks active={false} />); page.rerender(<OfficeToolTasks />);
  expect(screen.queryByRole('button', { name: '继续原任务' })).toBeNull();
});
