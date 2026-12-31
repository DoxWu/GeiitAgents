import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import userEvent from '@testing-library/user-event';
import { LocalMarkdown, PrivateMarkdown } from "../LocalMarkdown";
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { LocalDocument } from '@/types/workbench';
import { ReferenceLibrary } from '../ReferenceLibrary';
import { WorkflowInputs } from '../WorkflowInputs';
import { newWorkflow, newWorkflowNode } from '@/workflows/definition';

afterEach(() => {
  cleanup();
  useWorkbenchStore.setState({ unlocked: false, referenceDocuments: [] });
});

const stored = { id: 'v1', name: 'report.pdf', content: 'first\n\nsecond', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  location: { kind: 'page' as const, starts: [0, 7] } };
it('invalidates both a selected snapshot and queued excerpts on a concurrent update', async () => {
  const load = vi.fn();
  useWorkbenchStore.setState({ unlocked: true, referenceDocuments: [stored] });
  const user = userEvent.setup();
  render(<ReferenceLibrary valueContent="replacement" valueName="report.pdf" onLoad={load} />);
  await user.selectOptions(screen.getByLabelText('本机资料库'), 'v1');
  await user.click(screen.getByText(/搜索本机文本快照/));
  fireEvent.change(screen.getByLabelText('搜索资料库正文'), { target: { value: 'second' } });
  await user.click(await screen.findByRole('button', { name: '加入整页' }));
  expect(screen.getByRole('button', { name: /载入 1 份引用/ })).toBeEnabled();
  act(() => useWorkbenchStore.setState({ referenceDocuments: [{ ...stored, updatedAt: '2026-12-02T00:00:00Z' }] }));
  expect(screen.getByRole('button', { name: '删除所选材料' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: '更新所选快照' })).toBeNull();
  expect(screen.getByRole('button', { name: /载入 0 份引用/ })).toBeDisabled();
  expect(load).not.toHaveBeenCalled();
});

it('passes only the selected text of a long local snapshot to a document input node', async () => {
  const doc = { ...stored, original: btoa('original'), content: 'A'.repeat(60000) + 'last page', location: { kind: 'page' as const, starts: [0, 60000] } };
  useWorkbenchStore.setState({ unlocked: true, referenceDocuments: [doc] });
  const change = vi.fn(), node = newWorkflowNode('input_document', 0);
  const user = userEvent.setup();
  render(<WorkflowInputs graph={{ ...newWorkflow(), nodes: [node] }} input={{ reference: '', csv: '' }} change={change} />);
  await user.selectOptions(screen.getByLabelText(/工作台素材 ·/), '0');
  await user.selectOptions(await screen.findByLabelText('阅读位置'), '2');
  await user.click(screen.getByRole('button', { name: '将本段用于工作流' }));
  expect(change).toHaveBeenLastCalledWith(node.id, { kind: 'input_document', nodeId: node.id, name: 'report.pdf',
    content: '【report.pdf · 第 2 页 · 字符 60001–60009】\nlast page' });
});

it("renders Markdown without active HTML, remote images or navigable links", () => {
  const { container } = render(<PrivateMarkdown content={'# Local title\n\n![tracking](https://tracker.example/pixel)\n\n[link](https://outside.example)\n\n<script>alert(1)</script>\n<iframe src="https://outside.example"></iframe>\n\n| A | B |\n|---|---|\n| 1 | 2 |'} />);
  expect(screen.getByRole("heading", { name: "Local title" })).toBeInTheDocument();
  expect(screen.getByRole("table")).toBeInTheDocument();
  expect(container.querySelector("img, a, script, iframe")).toBeNull();
});

it('reopens a previously saved encrypted reference without selecting its source file again', async () => {
  useWorkbenchStore.setState({ unlocked: true, referenceDocuments: [{ id: 'saved-1', name: 'guide.md', content: '# Saved guide\n\nStored text.', createdAt: '2026-10-17T00:00:00.000Z', updatedAt: '2026-10-17T00:00:00.000Z' }] });
  function Harness() {
    const [document, setDocument] = useState<LocalDocument | null>(null);
    return <LocalMarkdown document={document} onChange={setDocument} />;
  }
  render(<Harness />);
  const user = userEvent.setup();
  await user.selectOptions(screen.getByRole('combobox', { name: '本机资料库' }), 'saved-1');
  await user.click(screen.getByRole('button', { name: '载入所选材料' }));
  expect(screen.getByRole('heading', { name: 'Saved guide' })).toBeInTheDocument();
});
