import { expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { McpTrial } from '../McpTrial';
import { useWorkbenchStore as store } from '@/store/workbenchStore';
import { callMcp, verifyCapability } from '@/api/capabilities';
import { parseChartCsv } from '@/officeTasks/chart';

vi.mock('@/api/capabilities', () => ({ callMcp:vi.fn(), verifyCapability:vi.fn() }));
vi.mock('@/hooks/useWorkbenchFence', () => ({ useWorkbenchFence:() => () => () => true }));
vi.mock('@/store/workbenchStore', () => {
  const state = {updateProject: vi.fn(), retryStorage: vi.fn()};
  return {useWorkbenchStore:{getState:() => state}};
});

it('binds one real-call consent to the typed inputs and maps nested results to an editable chart without calling twice', async () => {
  const rows = Array.from({length:80}, (_, index) => ({period:'week ' + index, total: index * 4}));
  vi.mocked(callMcp).mockResolvedValue({result:JSON.stringify({ rows })});
  const required = { required:true, description:'' };
  render(<McpTrial resource={{id:crypto.randomUUID(), sharedId:crypto.randomUUID(), name:'Sales', kind:'mcp', version:1, description:'', content:'', endpoint:'https://example.test/mcp',toolName:'sales',
    inputFields:[{...required,key:'limit',label:'行数',type:'number'},{...required,key:'preview',label:'预览',type:'boolean'}],
    outputFields:[{...required,key:'result',label:'结果',type:'string'}]}} />);
  fireEvent.click(screen.getByText(/试运行已保存/));
  const consent = screen.getByLabelText(/允许本次/), run = screen.getByText('运行一次');
  expect(run).toBeDisabled();
  fireEvent.click(consent); fireEvent.change(screen.getByLabelText(/行数/),{target:{value:'80'}});
  fireEvent.change(screen.getByLabelText(/预览/), {target:{value:'false'}});
  expect(consent).not.toBeChecked();
  fireEvent.click(consent); fireEvent.click(run);
  const path = await screen.findByLabelText('明细路径');
  expect(verifyCapability).toHaveBeenCalledTimes(2);
  expect(vi.mocked(callMcp).mock.calls[0][1]).toEqual({ limit:80, preview:false });
  expect(run).toBeDisabled();
  fireEvent.change(path,{target:{value:'result.rows'}});
  fireEvent.click(screen.getByText('将明细存为图表草稿'));
  expect(await screen.findByText(/已保存到图表/)).toBeVisible();
  const project = vi.mocked(store.getState().updateProject).mock.calls[0][1]!;
  expect(parseChartCsv(JSON.parse(project.content).csv, true).rows[79]).toEqual(['week 79', '316']);
  expect(callMcp).toHaveBeenCalledTimes(1);
});
