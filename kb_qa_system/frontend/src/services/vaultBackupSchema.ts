import { officeCheckpoint } from '@/officeTasks/officeCheckpoint';
import { OFFICE_TOOL_NAMES } from '@/officeTasks/toolProtocol';
import { validateEditorProjects } from './editorProjects';
import { vaultImageBytes } from './vaultAssets';
import { validateImageStudio, validateImageTasks } from '@/officeTasks/composition';
import type { VaultData } from '@/types/workbench';
import { artifactRoot } from '@/officeTasks/artifactSeries';
import { validateProfile } from './workbenchModel';
import { sha256Text } from '@/officeTasks/document';
import { validatePersonalInput } from '@/personal/items';
import { validatePersonalDraft } from '@/personal/itemDraft';
import { MAX_REMINDER_LINKS, validateReminderLinks } from '@/personal/reminderLinks';
import { validateReminderDraft, validateReminderTemplate } from '@/personal/reminderDraft';
import { textBytes, validateDraft, validateTextName, MAX_VERSION_BYTES } from '@/fileOrganizer/textEdit';
import { validFileName } from '@/fileOrganizer/plan';
import { WORKFLOW_SKIPPED_RESULT } from '@/workflows/executionPlan';
import { checkFileBindings, checkedInputImage, sameWorkflowInput, isFileNode } from '@/workflows/inputFiles';
import { validateWorkflow, validateWorkflowInput } from '@/workflows/definition';
import { validateCapability } from '@/agents/capabilities';
import { isBranchNode } from '@/workflows/definition';
import { validateAgent } from '@/agents/definition';
import { validatePptxDesign } from '@/officeTasks/pptxDesign';
import { validateWorkflowSchedule } from '@/workflows/schedule';
import { MAX_VAULT_IMAGE_BYTES, MAX_IMAGES_PER_MESSAGE, MAX_IMAGES_PER_TASK, validateGeneratedWorkImage, validateWorkImage } from './workbenchImages';

type Check = (value: unknown) => void;
const fail = (): never => { throw new Error('备份内容无效、超限或版本不兼容，当前工作台未更改。'); };
const str = (max: number, min = 0): Check => value => { if (typeof value !== 'string' || value.length < min || value.length > max || value.includes('\0')) fail(); };
const num = (max = Number.MAX_SAFE_INTEGER, min = 0): Check => value => { if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) fail(); };
const bool: Check = value => { if (typeof value !== 'boolean') fail(); };
const one = (...choices: unknown[]): Check => value => { if (!choices.includes(value)) fail(); };
const optional = (check: Check): Check => value => { if (value !== undefined) check(value); };
const nullable = (check: Check): Check => value => { if (value !== null) check(value); };
const arr = (check: Check, max: number): Check => value => { if (!Array.isArray(value) || value.length > max) fail(); (value as unknown[]).forEach(check); };
const obj = (shape: Record<string, Check>): Check => value => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail();
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !Object.prototype.hasOwnProperty.call(shape, key))) fail();
  for (const [key, check] of Object.entries(shape)) check(record[key]);
};
const id = str(200, 1), date: Check = value => { str(40, 1)(value); if (!Number.isFinite(Date.parse(value as string))) fail(); };
const hash: Check = value => { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail(); };
const filename: Check = value => { str(240, 1)(value); if (!validFileName(value as string)) fail(); };
const status = one('running', 'succeeded', 'failed', 'cancelled', 'interrupted');
const capabilityEvidence = obj({ state: one('unknown', 'supported', 'unsupported'), testedAt: optional(date), fingerprint: optional(hash), value: optional(num(2147483647, 1)) });
const capabilities = obj({ text: optional(capabilityEvidence), toolCalls: optional(capabilityEvidence), vision: optional(capabilityEvidence), contextWindow: optional(capabilityEvidence), maxOutputTokens: optional(capabilityEvidence) });
const profile = obj({ id, name: str(1000, 1), mode: one('relay', 'local', 'direct'), baseUrl: str(2048, 1), model: str(400, 1), imageModel: optional(str(200, 1)), maxTokens: optional(num(2147483647, 1)), textTestedAt: optional(date), toolTestedAt: optional(date), capabilities: optional(capabilities), apiKey: str(4096) });
const workImage = obj({ name: str(240), mimeType: one('image/png', 'image/jpeg', 'image/webp'), dataUrl: str(2_100_000, 1), bytes: num(1_500_000, 1) });
const originalImage = obj({ name: str(240), mimeType: one('image/png', 'image/jpeg', 'image/webp'), dataUrl: str(90_000_000, 1), bytes: num(64 * 1024 * 1024, 1) });
const conversation = obj({ id, kind: optional(one('knowledge-answer')), title: str(1000), profileId: str(200), updatedAt: date,
  messages: arr(obj({ id, role: one('user', 'assistant'), content: str(1_000_000), images: optional(arr(workImage, MAX_IMAGES_PER_MESSAGE)), createdAt: date, model: optional(str(1000)), finishReason: optional(one('stop', 'length', 'content_filter', 'tool_calls', 'unknown')) }), 100) });
const documentInput = { title: str(100, 1), instruction: str(10000, 1), outputFormat: optional(one('markdown', 'html', 'docx', 'pptx', 'xlsx', 'xls')), sourceName: optional(str(255)), sourceContent: optional(str(100000)), referenceImages: optional(arr(originalImage, MAX_IMAGES_PER_TASK)) };
const chartInput = obj({ title: str(80, 1), csv: str(100000, 1), categoryColumn: num(11), valueColumn: num(11), valueColumns: optional(arr(num(11), 6)), chartType: one('bar', 'horizontal_bar', 'line', 'pie', 'scatter'), unit: str(20) });
const chartReview = obj({ profileId: id, model: str(400, 1), answer: str(20000, 1), reviewedAt: date, imageSha256: hash, artifactSha256: hash });
const workflow: Check = value => { validateWorkflow(value); };
const agent: Check = value => { validateAgent(value); };
const workflowDraft: Check = value => { validateWorkflow(value, true); };
const workflowInput: Check = value => { validateWorkflowInput(value); };
const workflowSchedule: Check = value => { validateWorkflowSchedule(value); };
const task = obj({ id, type: one('document.generate-markdown', 'chart.generate', 'office.tools', 'workflow.run'), workflow: optional(obj({ definition: workflow, input: workflowInput })), officeInput: optional(obj({ ...documentInput, csv: optional(str(100000)) })), chartInput: optional(chartInput), chartReview: optional(chartReview), summary: optional(str(1_000_000)),
  title: str(1000), profileId: str(200), instruction: str(10000), outputFormat: optional(one('markdown', 'html', 'docx', 'pptx', 'xlsx', 'xls')), sourceName: optional(str(255)), sourceContent: optional(str(100000)), referenceImages: optional(arr(originalImage, MAX_IMAGES_PER_TASK)), status, createdAt: date, updatedAt: date, error: optional(str(100000)), toolRunIds: arr(id, 300), artifactIds: arr(id, 50), resumedFromTaskId: optional(id), resumeFromNodeId: optional(id) });
const finishReason = optional(one('stop', 'length', 'content_filter', 'tool_calls', 'unknown'));
const officeCall = obj({ id: str(100, 1), type: one('function'), function: obj({ name: one(...OFFICE_TOOL_NAMES), arguments: str(100000) }) });
const tool = obj({ id, taskId: id, workflowNodeId: optional(id), finishReason, tool: one('agent.capability', 'model.complete', 'workflow.condition', 'workflow.input_image', 'workflow.input_document', 'workflow.input_table', 'workflow.build_presentation', 'workflow.export_file', 'workflow.function', 'workflow.trigger', 'workflow.loop-iteration', 'document.edit', 'document.restore', 'document.export-docx', 'document.export-pptx', 'document.export-xlsx', 'document.export-xls', 'chart.check', 'chart.render', 'model.tools', 'office.inspect_csv', 'office.render_chart', 'office.create_document', 'office.search_wikipedia'),
  officeCalls: optional(arr(officeCall, 4)), officeReusedFrom: optional(id), searchAttempted: optional(bool),
  callId: optional(id), arguments: optional(str(1_000_000)), result: optional(str(1_000_000)), sourceArtifactId: optional(id), previousArtifactId: optional(id), outputArtifactId: optional(id), outputSha256: optional(hash), outputName: optional(str(300)), converterVersion: optional(str(100)), warnings: optional(arr(str(10000), 100)), status, model: optional(str(1000)), startedAt: date, finishedAt: optional(date), error: optional(str(100000)) });
const artifact = obj({ id, taskId: id, finishReason, kind: one('markdown', 'svg'), version: num(50, 1), parentArtifactId: optional(id), restoredFromArtifactId: optional(id), name: str(300, 1), mimeType: one('text/markdown', 'image/svg+xml'), content: str(1_000_001), sha256: hash, createdAt: date });
const itemInput = { kind: one('note', 'todo'), title: str(120), content: str(20000), tags: arr(str(30), 8), status: optional(one('open', 'done', 'cancelled')), priority: optional(one('normal', 'high', 'low')), dueAt: optional(nullable(date)) };
const itemMetadata = { id, revision: num(1_000_000, 1), createdAt: date, updatedAt: date, completedAt: nullable(date), archivedAt: optional(nullable(date)) };
const personalItem = obj({ ...itemInput, ...itemMetadata });
// Draft input may be an exact clone of a formal record in earlier clients.
const personalDraft = obj({ id, editId: id, baseRevision: num(1_000_000), input: obj({ ...itemInput, ...Object.fromEntries(Object.entries(itemMetadata).map(([k, v]) => [k, optional(v)])) }), tagsText: str(250), dueText: str(32), timezone: str(100, 1), updatedAt: date });
const recurrence = one('once', 'daily', 'weekly');
const reminderFields = { subject: str(200), body: str(100000), timezone: str(64), recurrence, next_run_at: date };
const serverReminder = obj({ ...reminderFields, next_run_at: nullable(date), id: num(undefined, 1), request_id: id, revision: num(undefined, 1), todo_id: nullable(num(undefined, 1)), recipient: str(320, 1), status: one('active', 'paused', 'cancelled', 'completed'), last_run_at: nullable(date), archived_at: optional(nullable(date)), created_at: date, updated_at: date });
const attempt: Check = value => {
  const kind = (value as { kind?: string })?.kind;
  if (kind === 'create') obj({ kind: one('create'), payload: obj({ ...reminderFields, request_id: id }) })(value);
  else if (kind === 'edit') obj({ kind: one('edit'), id: num(undefined, 1), payload: obj({ ...Object.fromEntries(Object.entries(reminderFields).map(([k, v]) => [k, optional(v)])), revision: num(undefined, 1), status: optional(one('active')) }) })(value);
  else fail();
};
const reminderLink = obj({ owner: str(3000, 1), itemId: id, requestId: id, reminderId: num(undefined, 1), revision: num(undefined, 1),
  subject: str(200, 1), status: one('active', 'paused', 'cancelled', 'completed'), recurrence, nextRunAt: nullable(date),
  timezone: str(64, 1), archived: bool, serverUpdatedAt: date, syncedAt: date });
const reminderDraft = obj({ owner: str(3000, 1), itemId: optional(id), form: obj({ subject: str(200), body: str(100000), timezone: str(64), time: str(30), recurrence, selected: str(40), reactivate: bool }), original: optional(serverReminder), attempt: optional(attempt), conflict: optional(bool), updatedAt: date });
const reminderTemplate = obj({ id, owner: str(3000, 1), name: str(60, 1), subject: str(200, 1), body: str(100000, 1), timezone: str(64, 1), recurrence });
const directory = { directoryName: str(1000, 1), directoryIdentity: optional(hash) };
const organizer = obj({ id, ...directory, destinationName: optional(str(1000, 1)), destinationIdentity: optional(hash), kind: one('rename', 'move', 'undo'), undoOf: optional(id), status: one('running', 'succeeded', 'failed', 'interrupted', 'needs-attention', 'undone'), createdAt: date, updatedAt: date,
  changes: arr(obj({ source: filename, target: filename, stage: filename, size: num(64 * 1024 * 1024), sha256: hash }), 500), error: optional(str(100000)), warnings: optional(arr(str(10000), 100)), retainedFiles: optional(arr(str(1000, 1), 1500)) });
const snapshot = obj({ text: str(256 * 1024), sha256: hash, identity: optional(hash) });
const fileMerge = obj({ base: snapshot, local: snapshot, current: snapshot });
const fileDraft = obj({ id, editId: id, ...directory, name: filename, before: snapshot, content: str(256 * 1024), newline: one('lf', 'crlf', 'cr', 'mixed'), bom: bool, restoredFrom: optional(id), restoreText: optional(str(256 * 1024)), merge: optional(fileMerge) });
const fileVersion = obj({ id, draftId: id, ...directory, name: filename, before: snapshot, after: snapshot, batch: optional(obj({ id, index: num(19), total: num(20, 1) })), status: one('not-started', 'running', 'succeeded', 'not-applied', 'interrupted', 'needs-attention'), createdAt: date, updatedAt: date, restoredFrom: optional(id), error: optional(str(100000)), inspection: optional(obj({ outcome: one('before', 'after', 'different'), checkedAt: date })), merge: optional(fileMerge) });
const referenceDocument = obj({ id, name: str(255, 1), content: str(100000, 1), createdAt: date, updatedAt: date });
const schema = obj({ editorProjects: optional(validateEditorProjects), imageTasks: optional(value => { validateImageTasks(value); }), imageDraft: optional(nullable(value => { validateImageStudio(value); })), capabilities: optional(arr(value => { validateCapability(value); }, 100)), pptxDraft: optional(nullable(value => { validatePptxDesign(value); })), agents: optional(arr(agent, 100)), workflows: optional(arr(workflow, 30)), workflowSchedules: optional(arr(workflowSchedule, 30)), workflowDraft: optional(nullable(workflowDraft)), profiles: arr(profile, 30), conversations: arr(conversation, 5000), taskRuns: optional(arr(task, 100)), toolRuns: optional(arr(tool, 30000)), artifacts: optional(arr(artifact, 5000)), referenceDocuments: optional(arr(referenceDocument, 20)),
  personalItems: optional(arr(personalItem, 500)), personalDrafts: optional(arr(personalDraft, 100)), reminderLinks: optional(arr(reminderLink, MAX_REMINDER_LINKS)), reminderDrafts: optional(arr(reminderDraft, 20)), reminderTemplates: optional(arr(reminderTemplate, 100)), organizerRuns: optional(arr(organizer, 100)), fileEditDraft: optional(nullable(fileDraft)), fileEditVersions: optional(arr(fileVersion, 50)) });

function unique(values: { id: string }[]) { if (new Set(values.map(v => v.id)).size !== values.length) fail(); }
function safeSvg(content: string) {
  if (/<!DOCTYPE|<!ENTITY|<\?/i.test(content)) fail();
  const doc = new DOMParser().parseFromString(content, 'image/svg+xml');
  if (doc.querySelector('parsererror') || doc.documentElement.localName !== 'svg') fail();
  const elements = new Set(['svg', 'g', 'title', 'desc', 'rect', 'text', 'line', 'polyline', 'circle', 'path']);
  const attributes = new Set(['xmlns', 'width', 'height', 'viewBox', 'role', 'aria-labelledby', 'id', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'fill', 'stroke', 'stroke-width', 'font-family', 'font-size', 'font-weight', 'text-anchor', 'transform', 'data-series', 'data-category', 'data-x', 'data-y', 'points', 'd']);
  for (const node of [doc.documentElement, ...doc.documentElement.querySelectorAll('*')]) {
    if (node.namespaceURI !== 'http://www.w3.org/2000/svg' || !elements.has(node.localName)) fail();
    for (const attr of Array.from(node.attributes)) {
      if (!attributes.has(attr.name) || ['fill', 'stroke'].includes(attr.name) && !/^(?:#[a-f\d]{3,8}|none)$/i.test(attr.value)) fail();
    }
  }
}
/** Validate before any destructive replacement. Unknown fields are rejected,
 * not discarded, so a newer client's data cannot be silently downgraded. */
export async function validateVaultBackup(value: unknown): Promise<VaultData> {
  try {
    schema(value); const data = value as VaultData;
    unique(data.agents ?? []); unique(data.capabilities ?? []);
    unique(data.workflows ?? []);
    unique(data.workflowSchedules ?? []);
    for (const schedule of data.workflowSchedules ?? []) {
      const workflow = (data.workflows ?? []).find(item => item.id === schedule.workflowId);
      if (!workflow || schedule.profileId && schedule.profileId !== '$account' && !data.profiles.some(profile => profile.id === schedule.profileId)) fail();
      // Editing a workflow deliberately parks schedules on their old revision.
      // An inert snapshot must survive backup, but can never run on a new graph.
      if (workflow!.revision === schedule.workflowRevision) checkFileBindings(workflow!, schedule.input);
      else if (workflow!.revision < schedule.workflowRevision || schedule.enabled || schedule.status !== 'paused' || schedule.nextRunAt !== undefined) fail();
    }
    for (const rows of [data.profiles, data.conversations, data.taskRuns ?? [], data.toolRuns ?? [], data.artifacts ?? [], data.referenceDocuments ?? [], data.personalItems ?? [], data.personalDrafts ?? [], data.reminderTemplates ?? [], data.organizerRuns ?? [], data.fileEditVersions ?? []]) unique(rows);
    for (const p of data.profiles) {
      validateProfile(p); if (/[^\x21-\x7e]/.test(p.apiKey)) fail();
      for (const evidence of Object.values(p.capabilities ?? {})) {
        if (!evidence) continue;
        const probed = evidence.state === 'supported' || evidence.state === 'unsupported';
        if (probed !== Boolean(evidence.testedAt && evidence.fingerprint)) fail();
        if (evidence.state === 'unknown' && evidence.value !== undefined) fail();
      }
    }

    for (const c of data.conversations) {
      unique(c.messages);
      const images = c.messages.flatMap(message => message.images ?? []);
      for (const image of images) { validateWorkImage(image); }
    }
    for (const task of data.taskRuns ?? []) for (const image of task.referenceImages ?? []) { validateGeneratedWorkImage(image); }
    if (vaultImageBytes(data) > MAX_VAULT_IMAGE_BYTES) fail();
    for (const p of data.personalItems ?? []) validatePersonalInput(p);
    for (const d of data.personalDrafts ?? []) { validatePersonalDraft(d); if (d.input.kind === 'todo' && (!d.input.status || !d.input.priority || d.input.dueAt === undefined)) fail(); }
    validateReminderLinks(data.reminderLinks ?? [], data.personalItems ?? [], data.reminderDrafts ?? []);
    for (const d of data.reminderDrafts ?? []) validateReminderDraft(d);
    if (new Set((data.reminderDrafts ?? []).map(d => d.owner)).size !== (data.reminderDrafts ?? []).length) fail();
    for (const t of data.reminderTemplates ?? []) validateReminderTemplate(t);
    const tasks = new Map((data.taskRuns ?? []).map(t => [t.id, t])), artifacts = new Map((data.artifacts ?? []).map(a => [a.id, a])), tools = new Map((data.toolRuns ?? []).map(t => [t.id, t]));
    for (const t of tasks.values()) {
      if (t.resumedFromTaskId && (!tasks.has(t.resumedFromTaskId) || t.resumedFromTaskId === t.id || tasks.get(t.resumedFromTaskId)!.type !== 'workflow.run')) fail();
      if (t.resumeFromNodeId && !t.resumedFromTaskId) fail();
      if (t.resumedFromTaskId) {
        const seen = new Set([t.id]);
        let ancestor = tasks.get(t.resumedFromTaskId);
        while (ancestor) {
          if (seen.has(ancestor.id) || !ancestor.workflow || !t.workflow
            || JSON.stringify(ancestor.workflow.definition) !== JSON.stringify(t.workflow.definition)
            || !sameWorkflowInput(ancestor.workflow.input, t.workflow.input)) fail();
          seen.add(ancestor.id);
          ancestor = ancestor.resumedFromTaskId ? tasks.get(ancestor.resumedFromTaskId) : undefined;
        }
      }
      if ((t.type === 'workflow.run') !== Boolean(t.workflow)) fail();
      if (t.chartReview && (t.type !== 'chart.generate' || t.chartReview.profileId !== '$account' && !data.profiles.some(profile => profile.id === t.chartReview!.profileId)
        || !t.artifactIds.some(artifactId => artifacts.get(artifactId)?.sha256 === t.chartReview!.artifactSha256))) fail();
      const recordedPlans = t.toolRunIds.some(id => {
        const step = tools.get(id);
        return step && (step.officeCalls || step.officeReusedFrom || step.searchAttempted !== undefined);
      });
      if (recordedPlans) officeCheckpoint(t, tools, artifacts);
      if (t.workflow) {
        checkFileBindings(t.workflow.definition, t.workflow.input);
        if (t.resumeFromNodeId && !t.workflow.definition.nodes.some(node => node.id === t.resumeFromNodeId)) fail();
        const steps = t.toolRunIds.map(id => tools.get(id)).filter(step => step?.workflowNodeId);
        const nodeSteps = steps.filter(step => !['workflow.loop-iteration', 'agent.capability'].includes(step!.tool));
        if (new Set(nodeSteps.map(step => step!.workflowNodeId)).size !== nodeSteps.length) fail();
        if (t.status === 'succeeded' && ((!t.resumedFromTaskId && nodeSteps.length !== t.workflow.definition.nodes.length) || !nodeSteps.length || nodeSteps.some(step => step!.status !== 'succeeded'))) fail();
      }
      if (new Set(t.artifactIds).size !== t.artifactIds.length || new Set(t.toolRunIds).size !== t.toolRunIds.length) fail();
      if (t.artifactIds.some(id => artifacts.get(id)?.taskId !== t.id) || t.toolRunIds.some(id => tools.get(id)?.taskId !== t.id)) fail();
    }
    for (const t of tools.values()) {
      if (t.workflowNodeId) {
        const node = tasks.get(t.taskId)?.workflow?.definition.nodes.find(n => n.id === t.workflowNodeId);
        if (!node) fail();
        if (isFileNode(node!) && t.status === 'succeeded' && t.result !== WORKFLOW_SKIPPED_RESULT) {
          const input = tasks.get(t.taskId)!.workflow!.input;
          const file = input.files?.find(item => item.nodeId === t.workflowNodeId);
          if (!file) fail();
          else if (file.kind === 'input_image') await checkedInputImage(input, file.nodeId, t.result);
          else if (file.kind === 'input_table' ? t.result !== file.content : artifacts.get(t.outputArtifactId ?? '')?.content !== file.content) fail();
        }
        if (t.tool === 'agent.capability') {
          const details = JSON.parse(t.arguments ?? '{}');
          if (!t.callId || !['agent', 'agent_condition'].includes(node!.kind)
            || !node!.agent?.capabilities?.some(resource => resource.id === details.resourceId && resource.kind === details.kind && resource.kind !== 'skill')) fail();
        } else if (t.tool !== (isFileNode(node!) || node!.kind === 'build_presentation' || node!.kind === 'export_file' ? 'workflow.' + node!.kind : node!.kind === 'trigger' ? 'workflow.trigger' : node!.kind === 'function' ? 'workflow.function' : isBranchNode(node!) ? 'workflow.condition' : node!.kind === 'loop' && t.callId ? 'workflow.loop-iteration' : ['generate_document', 'loop', 'agent'].includes(node!.kind) ? 'model.complete' : `office.${node!.kind}`)) fail();
      } else if (tasks.get(t.taskId)?.workflow && !['document.export-docx', 'document.export-pptx', 'document.export-xlsx', 'document.export-xls'].includes(t.tool)) fail();
      if (!tasks.get(t.taskId)?.toolRunIds.includes(t.id)) fail();
      for (const reference of [t.sourceArtifactId, t.previousArtifactId, t.outputArtifactId]) {
        if (reference && artifacts.get(reference)?.taskId !== t.taskId) fail();
      }
    }
    const seriesVersions = new Set<string>(), parentChildren = new Set<string>();
    const taskArtifacts = new Map<string, typeof data.artifacts>();
    for (const a of artifacts.values()) taskArtifacts.set(a.taskId, [...(taskArtifacts.get(a.taskId) ?? []), a]);
    for (const a of artifacts.values()) {
      if (!tasks.get(a.taskId)?.artifactIds.includes(a.id) || a.mimeType !== (a.kind === 'svg' ? 'image/svg+xml' : 'text/markdown') || await sha256Text(a.content) !== a.sha256) fail();
      for (const parentId of [a.parentArtifactId, a.restoredFromArtifactId]) if (parentId && (artifacts.get(parentId)?.taskId !== a.taskId || artifacts.get(parentId)!.version >= a.version)) fail();
      if (tasks.get(a.taskId)?.type === 'office.tools') {
        const members = taskArtifacts.get(a.taskId)!, root = artifactRoot(a, members), key = `${root}:${a.version}`;
        if (seriesVersions.has(key)) fail(); seriesVersions.add(key);
        if (a.parentArtifactId) {
          const parent = artifacts.get(a.parentArtifactId)!;
          if (a.kind !== 'markdown' || a.version !== parent.version + 1 || a.name !== parent.name || parentChildren.has(parent.id)) fail();
          parentChildren.add(parent.id);
        } else if (a.version !== 1) fail();
        if (a.restoredFromArtifactId && (!a.parentArtifactId || artifactRoot(artifacts.get(a.restoredFromArtifactId)!, members) !== root)) fail();
      }
      if (a.kind === 'svg') safeSvg(a.content);
    }
    const checkSnapshot = async (s: { text: string; sha256: string }) => { textBytes(s.text); if (await sha256Text(s.text) !== s.sha256) fail(); };
    if (data.fileEditDraft) {
      validateDraft(data.fileEditDraft); await checkSnapshot(data.fileEditDraft.before);
      if (data.fileEditDraft.merge) for (const snapshot of [data.fileEditDraft.merge.base, data.fileEditDraft.merge.local, data.fileEditDraft.merge.current]) await checkSnapshot(snapshot);
    }
    let bytes = 0;
    const batches = new Map<string, { total: number; indices: Set<number>; names: Set<string>; directory: string }>();
    for (const r of data.fileEditVersions ?? []) {
      if (r.status === 'not-started' && !r.batch) fail();
      if (!r.batch) continue;
      const { id, index, total } = r.batch, directory = JSON.stringify([r.directoryName, r.directoryIdentity]);
      if (index >= total) fail();
      const batch = batches.get(id) ?? { total, indices: new Set<number>(), names: new Set<string>(), directory };
      if (batch.total !== total || batch.directory !== directory || batch.indices.has(index) || batch.names.has(r.name.toLowerCase())) fail();
      batch.indices.add(index); batch.names.add(r.name.toLowerCase()); batches.set(id, batch);
    }
    for (const r of data.fileEditVersions ?? []) {
      validateTextName(r.name); await checkSnapshot(r.before); await checkSnapshot(r.after);
      bytes += textBytes(r.before.text).length + textBytes(r.after.text).length;
      if (r.merge) for (const snapshot of [r.merge.base, r.merge.local, r.merge.current]) { await checkSnapshot(snapshot); bytes += textBytes(snapshot.text).length; }
    }
    if (bytes > MAX_VERSION_BYTES) fail();
    for (const r of data.organizerRuns ?? []) {
      if (!r.changes.length || new Set(r.changes.map(c => c.source)).size !== r.changes.length || new Set(r.changes.map(c => c.target)).size !== r.changes.length || r.changes.some(c => !c.stage.startsWith('.geiit-stage-'))) fail();
    }
    return data;
  } catch { return fail(); }
}
