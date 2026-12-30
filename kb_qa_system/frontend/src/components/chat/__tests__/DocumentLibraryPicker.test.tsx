import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { getDocuments } from '@/api/document';
import type { DocumentListResponse, DocumentResponse } from '@/types/document';
import { DocumentLibraryPicker } from '../DocumentLibraryPicker';

vi.mock('@/api/document', () => ({ getDocuments: vi.fn() }));
const orgs = [1, 2].map(id => ({ id, name: '组织' + id, slug: 'org' + id, description: '', isActive: true }));
const props = { open: true, onClose: vi.fn(), onSelect: vi.fn(), organizations: orgs, initialScope: 'organization:1' as const };

function page(id: number, title: string, next?: number): DocumentListResponse {
  const item = { id, title, file_name: title + '.txt', file_type: '.txt', file_size: 1, status: 'completed',
    visibility: 'organization', organization_id: id, organization_name: '组织' + id } as DocumentResponse;
  return { items: [item], page: 1, total: next ? 2 : 1, page_size: 20, next_cursor: next };
}
beforeEach(() => { vi.clearAllMocks(); });

it('cancels old cursor pages on a scope switch and does not fall back after removal', async () => {
  let complete!: (data: DocumentListResponse) => void;
  vi.mocked(getDocuments).mockResolvedValueOnce(page(1, '第一组', 27))
    .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockResolvedValueOnce(page(2, '第二组'));
  const view = render(<DocumentLibraryPicker {...props} />);
  fireEvent.click(await screen.findByText('加载更多'));
  await waitFor(() => expect(getDocuments).toHaveBeenCalledTimes(2));
  const [params, signal] = vi.mocked(getDocuments).mock.calls[1];
  expect(params).toMatchObject({ scope: 'organization:1', cursor: 27 });
  fireEvent.change(screen.getByLabelText('选文范围'), { target: { value: 'organization:2' } });
  expect(signal?.aborted).toBe(true);
  expect(await screen.findByText('第二组')).toBeVisible();
  await act(async () => complete(page(1, '旧的第二页')));
  expect(screen.queryByText('旧的第二页')).toBeNull();
  view.rerender(<DocumentLibraryPicker {...props} organizations={[orgs[0]]} />);
  expect(screen.queryByText('第二组')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('不可用');
  expect(getDocuments).toHaveBeenCalledTimes(3);
  expect(props.onSelect).not.toHaveBeenCalled();
});

it('debounces input and reports a repeated cursor instead of offering an ineffective load button', async () => {
  vi.mocked(getDocuments).mockResolvedValueOnce(page(1, '初始', 12))
    .mockResolvedValueOnce(page(1, '检索', 55)).mockResolvedValueOnce(page(1, '检索', 55));
  render(<DocumentLibraryPicker {...props} />);
  await screen.findByText('初始');
  const field = screen.getByLabelText('搜索可问答文档');
  for (const value of ['a', 'ab', 'abc']) fireEvent.change(field, { target: { value } });
  expect(screen.queryByText('初始')).toBeNull();
  await screen.findByText('检索');
  expect(getDocuments).toHaveBeenCalledTimes(2);
  expect(vi.mocked(getDocuments).mock.calls[1][0]).toMatchObject({ scope: 'organization:1', search: 'abc' });
  fireEvent.click(screen.getByText('加载更多'));
  expect(await screen.findByText('点击重试')).toBeVisible();
  expect(screen.queryByText('加载更多')).toBeNull();
});
