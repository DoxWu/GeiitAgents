import { webcrypto } from 'node:crypto';
import { TextEncoder, TextDecoder } from 'node:util';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { newAgent } from '@/agents/definition';
import { workImageFromBase64 } from '@/services/workbenchImages';
import { parseFirstXlsxSheet } from '@/officeTasks/xlsx';
import * as raster from '@/officeTasks/chartImage';
import type { ToolCheckpoint } from '@/officeTasks/toolRunner';
import { executionPlan } from './executionPlan';
import type { WorkflowFile } from './inputFiles';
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

it('scopes each private input to direct edges and rejects a substituted image before another request', async () => {
  const start = newWorkflowNode('trigger', 0), photo = newWorkflowNode('input_image', 1), doc = newWorkflowNode('input_document', 2);
  const vision = newWorkflowNode('generate_document', 3), other = newWorkflowNode('generate_document', 4);
  const graph = { ...newWorkflow(), nodes: [start, photo, doc, vision, other], edges: [
    { from: start.id, to: photo.id }, { from: start.id, to: doc.id }, { from: start.id, to: other.id },
    { from: photo.id, to: vision.id }, { from: doc.id, to: vision.id },
  ] };
  const image = workImageFromBase64(png, 'private.png');
  const files: WorkflowFile[] = [{ nodeId: photo.id, kind: 'input_image', image },
    { nodeId: doc.id, kind: 'input_document', name: 'brief.md', content: '私有文档原文' }];
  const model = vi.fn<Parameters<typeof runWorkflow>[4]>(async () => ({ content: '# 验收结果', model: 'mock', finishReason: 'stop' }));
  const steps: ToolCheckpoint[] = [];
  const save = async (event: ToolCheckpoint) => { if (event.step.status === 'succeeded') steps.push(event); };
  await expect(runWorkflow('task', graph, { ...input, files: files.slice(1) }, signal, model, save)).rejects.toThrow('图片输入');
  await expect(runWorkflow('task', graph, { ...input, files }, signal, model, save, { completedResults: new Map([[photo.id, 'changed']]) })).rejects.toThrow('原始记录');
  expect(model).not.toHaveBeenCalled();
  await runWorkflow('task', graph, { ...input, files }, signal, model, save);
  expect(model).toHaveBeenCalledTimes(2);
  expect(model.mock.calls[0][0].referenceImages).toEqual([image]);
  expect(model.mock.calls[0][0].sourceContent).toContain('私有文档原文');
  expect(model.mock.calls[1][0].referenceImages).toBeUndefined();
  expect(model.mock.calls[1][0].sourceContent).not.toMatch(/私有文档原文|private.png|brief.md/);
  expect(JSON.stringify(steps)).not.toContain(png);
  expect(JSON.parse(steps[1].step.result!)).toMatchObject({ sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const portable = exportWorkflowDefinition(graph);
  expect(portable).not.toMatch(/私有文档原文|private.png|brief.md/);
  await expect(runWorkflow('new', importWorkflowDefinition(portable), { ...input, files }, signal, model, save)).rejects.toThrow('匹配的输入文件');
});

it('uses the selected table instead of shared CSV and preserves it through template remapping and XLSX delivery', async () => {
  const source = newWorkflowNode('input_table', 0), chart = newWorkflowNode('render_chart', 1), file = newWorkflowNode('export_file', 2);
  file.exportFormat = 'xlsx'; chart.tablePort = { nodeId: source.id, path: '' };
  const graph = importWorkflowDefinition(exportWorkflowDefinition({ ...newWorkflow(), nodes: [source, chart, file], edges: [
    { from: source.id, to: chart.id }, { from: source.id, to: file.id },
  ] }));
  expect(graph.nodes[1].tablePort!.nodeId).toBe(graph.nodes[0].id);
  const files: WorkflowFile[] = [{ nodeId: graph.nodes[0].id, kind: 'input_table', name: '表.csv', content: input.csv }];
  const values = { reference: '', csv: '不可用', files };
  const ports: FilePorts = { graph, input: values, taskId: 'run', results: new Map(), artifacts: new Map(), decks: new Map() };
  await runWorkflow('run', graph, values, signal, vi.fn(), async ({ step, artifact }) => {
    if (step.result) ports.results.set(step.workflowNodeId!, step.result);
    if (artifact) ports.artifacts.set(step.workflowNodeId!, artifact);
  });
  expect(ports.artifacts.get(graph.nodes[1].id)?.content).toContain('001');
  const result = await renderFilePort(ports, graph.nodes[2], signal);
  expect((await parseFirstXlsxSheet(result.file!.bytes)).csv).toBe(input.csv);
  ports.results.set(graph.nodes[0].id, '编号,销量\nX,42');
  await expect(renderFilePort(ports, graph.nodes[2], signal)).rejects.toThrow('表格输入');
});

it('previews mutually exclusive paths without letting a second edge bypass a skipped picture', async () => {
  const gate = newWorkflowNode('condition', 0), photo = newWorkflowNode('input_image', 1), always = newWorkflowNode('create_document', 2);
  const visual = newWorkflowNode('loop', 3), fallback = newWorkflowNode('generate_document', 4);
  gate.condition!.value = '出图';
  const graph = validateWorkflow({ ...newWorkflow(), nodes: [gate, photo, always, visual, fallback], edges: [
    { from: gate.id, to: photo.id, when: 'true' }, { from: gate.id, to: fallback.id, when: 'false' },
    { from: photo.id, to: visual.id }, { from: always.id, to: visual.id },
  ] });
  expect(executionPlan(graph)).toMatchObject({ minimum: 1, maximum: 3, paths: 2 });
  const model = vi.fn<Parameters<typeof runWorkflow>[4]>(async () => ({ content: '# 完成', model: 'fixture', finishReason: 'stop' }));
  await runWorkflow('run', graph, { ...input, files: [{ nodeId: photo.id, kind: 'input_image', image: workImageFromBase64(png, 'test.png') }] }, signal, model, async () => {});
  expect(model.mock.calls.map(call => call[1].id)).toEqual([fallback.id]);
});
