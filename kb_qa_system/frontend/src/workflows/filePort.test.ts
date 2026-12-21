import { webcrypto } from 'node:crypto';
import { TextEncoder, TextDecoder } from 'node:util';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { newAgent } from '@/agents/definition';
import { workImageFromBase64 } from '@/services/workbenchImages';
import { parseFirstXlsxSheet } from '@/officeTasks/xlsx';
import * as raster from '@/officeTasks/chartImage';
import type { ToolCheckpoint } from '@/officeTasks/toolRunner';
import { newWorkflow, newWorkflowNode, validateWorkflow } from './definition';
import { runWorkflow, WORKFLOW_SKIPPED_RESULT } from './runner';
import { exportWorkflowDefinition, importWorkflowDefinition } from './portable';
import { renderFilePort, type FilePorts } from './filePort';

beforeEach(() => { vi.stubGlobal('crypto', webcrypto); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('TextDecoder', TextDecoder); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const input = { reference: '', csv: '编号,销量\n001,12\n002,18' };
const signal = new AbortController().signal;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

it.each([true, false])('gates a checked table, chart, presentation and export on the agent decision %s', async decision => {
  const read = newWorkflowNode('inspect_csv', 0), gate = newWorkflowNode('agent_condition', 1), chart = newWorkflowNode('render_chart', 2);
  gate.agent = { ...newAgent(), name: '月报判断', instructions: '决定是否生成', outputFields: [{ key: 'decision', type: 'boolean', label: '生成', description: '', required: true }] };
  gate.bindings = { context: { source: 'previous', value: '' } };
  chart.tablePort = { nodeId: read.id, path: '' };
  const deck = newWorkflowNode('build_presentation', 3), file = newWorkflowNode('export_file', 4);
  const graph = importWorkflowDefinition(exportWorkflowDefinition({ ...newWorkflow(), nodes: [read, gate, chart, deck, file], edges: [
    { from: read.id, to: gate.id }, { from: read.id, to: chart.id }, { from: gate.id, to: chart.id, when: 'true' },
    { from: chart.id, to: deck.id }, { from: deck.id, to: file.id },
  ] }));
  const model = vi.fn(async () => ({ content: JSON.stringify({ decision }), model: 'fixture', finishReason: 'stop' as const }));
  const image = vi.spyOn(raster, 'chartSvgToPng').mockResolvedValue(workImageFromBase64(png, 'chart.png'));
  const events: ToolCheckpoint[] = [];
  await runWorkflow('task', graph, input, signal, model, async e => { if (e.step.status === 'succeeded') events.push(e); });
  expect(model).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(5);
  expect(image).toHaveBeenCalledTimes(decision ? 1 : 0);
  if (!decision) {
    expect(events.slice(2).every(e => e.step.result === WORKFLOW_SKIPPED_RESULT && !e.artifact)).toBe(true);
    return;
  }
  expect(events[2].artifact?.content).toContain('001');
  expect(JSON.parse(events[3].step.result!)).toMatchObject({ kind: 'presentation', pages: 1 });
  expect(JSON.parse(events[4].step.result!).bytes).toBeGreaterThan(500);
});

it('writes the original inspected cells to XLSX and rejects incompatible targets before execution', async () => {
  const table = newWorkflowNode('inspect_csv', 0), file = newWorkflowNode('export_file', 1);
  const graph = { ...newWorkflow(), nodes: [table, file], edges: [{ from: table.id, to: file.id }] };
  expect(() => validateWorkflow(graph)).toThrow('匹配的上游成果');
  file.exportFormat = 'xlsx';
  const ports: FilePorts = { graph: validateWorkflow(graph), taskId: 'run', results: new Map(), artifacts: new Map(), decks: new Map() };
  await runWorkflow('run', graph, input, signal, vi.fn(), async ({ step }) => {
    if (step.result) ports.results.set(step.workflowNodeId!, step.result);
  });
  const { file: output } = await renderFilePort(ports, file, signal);
  expect((await parseFirstXlsxSheet(output!.bytes)).csv).toBe(input.csv);
  const zip = await JSZip.loadAsync(output!.bytes);
  expect(await zip.file('xl/worksheets/sheet1.xml')!.async('text')).not.toContain('<f>');
});
