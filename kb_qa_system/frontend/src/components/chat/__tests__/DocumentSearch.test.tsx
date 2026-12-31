import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpClientError } from '@/api/client';
import { findDocumentText } from '@/api/documentChat';
import type { DocumentChatUploadResponse, DocumentMatches } from '@/types/documentChat';
import { defaultReading } from '@/services/documentReading';
import { DocumentReading } from '../DocumentReading';

vi.mock('@/api/documentChat', () => ({ findDocumentText: vi.fn() }));
const find = vi.mocked(findDocumentText);
const file: DocumentChatUploadResponse = {
  session_id: 'session', file_name: 'a.txt', char_count: 99999, file_type: '.txt',
  file_size: 120000, truncated: false, context_limit: 50000, context_mode: 'excerpts', can_search: true,
};
const first = { start: 11, end: 15, text: '😀甲乙丙丁', match_start: 12, match_end: 13 };
const result = { items: [first], next_cursor: 13 };

function setup() {
  const change = vi.fn(), onUnavailable = vi.fn();
  const editor = (source: DocumentChatUploadResponse) =>
    <DocumentReading key={source.session_id} file={source} choice={defaultReading(source)}
      change={change} disabled={false} onUnavailable={onUnavailable} />;
  const view = render(editor(file));
  fireEvent.click(screen.getByRole('button', { name: '查找原文' }));
  const input = screen.getByLabelText('原文关键词');
  const submit = screen.getByRole('button', { name: '查找' });
  const fill = (value: string) => fireEvent.change(input, { target: { value } });
  const run = (value: string) => {
    fill(value);
    fireEvent.click(submit);
  };
  const replace = (source: DocumentChatUploadResponse) => view.rerender(editor(source));
  return { input, submit, fill, run, change, onUnavailable, replace };
}

describe('查找原文', () => {
  beforeEach(() => find.mockReset());

  it('按码点高亮、翻页，核对后只设置阅读范围', async () => {
    const { run, change } = setup();
    const second = { start: 16, end: 17, text: '甲乙', match_start: 16, match_end: 17 };
    find.mockResolvedValueOnce(result).mockResolvedValueOnce({ items: [second] }).mockResolvedValueOnce(result);
    run('  甲乙 ');
    const mark = await screen.findByText('甲乙');
    expect(mark.tagName).toBe('MARK');
    expect(screen.getByLabelText('上一页匹配')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('下一页匹配'));
    await screen.findByText(/第 2 页/);
    expect(screen.getByLabelText('下一页匹配')).toBeDisabled();
    fireEvent.click(screen.getByLabelText('上一页匹配'));
    await screen.findByText(/第 1 页/);
    expect(find.mock.calls.map(([id, term, cursor]) => [id, term, cursor])).toEqual([
      ['session', '甲乙', 0], ['session', '甲乙', 13], ['session', '甲乙', 0],
    ]);
    expect(change).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('用这段提问'));
    expect(change).toHaveBeenCalledWith({ mode: 'range', start: '11', end: '15' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('修改关键词、切换材料和关闭后忽略迟到的正文及错误', async () => {
    const { run, fill, replace, onUnavailable } = setup();
    let resolve!: (page: DocumentMatches) => void;
    let reject!: (err: Error) => void;
    find.mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockImplementationOnce(() => new Promise((_, failed) => { reject = failed; }));
    run('甲乙');
    fill('新问题');
    expect(find.mock.calls[0][3].aborted).toBe(true);
    await act(async () => resolve(result));
    expect(screen.queryByText('用这段提问')).toBeNull();
    run('新问题');
    replace({ ...file, session_id: 'b' });
    expect(find.mock.calls[1][3].aborted).toBe(true);
    await act(async () => reject(new HttpClientError(404, '过期')));
    expect(onUnavailable).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByText('查找原文'));
    expect(screen.getByLabelText('原文关键词')).toHaveValue('');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    replace({ ...file, session_id: 'old', can_search: undefined });
    expect(screen.queryByText('查找原文')).toBeNull();
  });

  it('保留超长输入供修正，拒绝异常位置，短暂错误可重试', async () => {
    const { run, input, submit, onUnavailable } = setup();
    find.mockResolvedValueOnce({ items: [first, first] })
      .mockRejectedValueOnce(new Error('稍后再试'))
      .mockResolvedValueOnce({ items: [] });
    run('😀'.repeat(151));
    expect(input).toHaveValue('😀'.repeat(151));
    expect(submit).toBeDisabled();
    expect(find).not.toHaveBeenCalled();
    run('😀'.repeat(150));
    await screen.findByText(/无法核对/);
    expect(screen.queryByText('用这段提问')).toBeNull();
    fireEvent.click(submit);
    await screen.findByText('稍后再试');
    fireEvent.click(submit);
    await screen.findByText('未找到匹配的原文');
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  it.each([403, 404, 409])('状态 %i 清掉结果和已失效的文档', async status => {
    const { run, onUnavailable, change } = setup();
    find.mockResolvedValueOnce(result).mockRejectedValueOnce(new HttpClientError(status, '文档不可用'));
    run('甲乙');
    await screen.findByText('用这段提问');
    fireEvent.click(screen.getByLabelText('下一页匹配'));
    await waitFor(() => expect(onUnavailable).toHaveBeenCalledOnce());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(change).not.toHaveBeenCalled();
  });
});
