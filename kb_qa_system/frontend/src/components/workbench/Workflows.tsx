import { parseChartCsv } from '@/officeTasks/chart';
import { useWorkbookPicker } from './useWorkbookPicker';
import { ModelProgress } from './ModelProgress';
import { matchesReference } from '@/services/references';
import { firstPage, pageSize } from '@/api/library';
import { LibrarySearch } from './LibrarySearch';
import { TaskNavigation } from './TaskNavigation';
import { useTaskNavigation } from '@/hooks/useTaskNavigation';
import { useEffect, useRef, useState } from 'react';
import { Download, FileUp } from 'lucide-react';
import { ACCOUNT_MODEL_ID, useWorkbenchStore } from '@/store/workbenchStore';
import { NODE_LABELS, autoLayoutWorkflow, isWorkflowModelNode, maxWorkflowModelRequests, newWorkflow, newWorkflowNode, pruneAgentStepBindings, validateWorkflow, type WorkflowConditionOperator, type WorkflowConditionSource, type WorkflowDefinition, type WorkflowInput, type WorkflowNode, type WorkflowNodeKind } from '@/workflows/definition';
import { fileInputs, formatsFor, workflowOrder, type WorkflowFileFormat } from '@/workflows/definition';
import { WorkflowInputs } from './WorkflowInputs';
import { WorkflowPreview } from './WorkflowPreview';
import { fileName, isFileNode, type WorkflowFile } from '@/workflows/inputFiles';
import { WorkflowFiles } from './WorkflowFiles';
import { WorkflowCanvas } from './WorkflowCanvas';
import { ToolArtifact } from './ToolArtifact';
import { GenerationPreview } from './GenerationPreview';
import { finishLabel } from '@/services/modelStream';
import type { TaskStatus } from '@/types/workbench';
import { exportWorkflowDefinition, readWorkflowFile, MAX_WORKFLOW_FILE_BYTES, WORKFLOW_VERSION } from '@/workflows/portable';
import { dependencies, reviewRequired } from '@/workflows/sharing';
import { WorkflowTransferPanel, type TransferRequest } from './WorkflowTransferPanel';
import type { WorkflowSchedule, WorkflowScheduleKind } from '@/workflows/schedule';
import { FunctionNodeFields } from './FunctionNodeFields';
import { isBranchNode } from '@/workflows/definition';
import { AgentNodeFields } from './AgentNodeFields';
import { useOrganizationOptions } from '@/hooks/useOrganizationOptions';
import { useAuthStore } from '@/store/authStore';
import { hasLocalMcp, workflowHasLocalMcp } from '@/agents/capabilities';
import { Hint } from './Hint';
import { deleteOrganizationWorkflow, getOrganizationWorkflow, listOrganizationWorkflows, publishOrganizationWorkflow, updateOrganizationWorkflow, type OrganizationWorkflowSummary } from '@/api/organizations';

const statuses: Record<TaskStatus, string> = { running: '运行中', succeeded: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' };
const scheduleStatuses = { enabled: '已启用', paused: '已暂停', 'awaiting-device': '待设备', 'awaiting-authorization': '待授权', error: '需处理' } as const;
const RUNS_PER_PAGE = 10;
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function Workflows({ focus, active = true }: {focus?: { id: string }; active?: boolean} = {}) {
  const store = useWorkbenchStore();
  const organizations = useOrganizationOptions();
  const currentUser = useAuthStore(state => state.user);
  const userId = currentUser?.id;
  const [draft, setDraft] = useState<WorkflowDefinition>(() => clone(store.workflowDraft ?? newWorkflow())), [dirty, setDirty] = useState(Boolean(store.workflowDraft)), [selected, setSelected] = useState('');
  const stageDraft = store.stageWorkflowDraft ?? (() => true);
  const clearDraft = store.clearWorkflowDraft ?? (async () => {});
  const [input, setInput] = useState<WorkflowInput>({ reference: '', csv: '' });
  const workbook = useWorkbookPicker(active);
  const [sheetNotice, setSheetNotice] = useState('');
  const [inputSheet, setInputSheet] = useState('');
  const [inputError, setInputError] = useState('');
  const [draftPending, setDraftPending] = useState(false);
  const [from, setFrom] = useState(''), [to, setTo] = useState(''), [edgeWhen, setEdgeWhen] = useState<'' | 'true' | 'false'>(''), [profileId, setProfileId] = useState('');
  const [consent, setConsent] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [resumeConsent, setResumeConsent] = useState(false);
  const [scheduleKind, setScheduleKind] = useState<WorkflowScheduleKind>('interval');
  const [scheduleMinutes, setScheduleMinutes] = useState('60');
  const [scheduleEvent, setScheduleEvent] = useState('manual.event');
  const [eventInput, setEventInput] = useState<'fixed' | 'reference' | 'csv'>('fixed');
  const [coalesce, setCoalesce] = useState(false);
  const [scheduleConsent, setScheduleConsent] = useState<Record<string, boolean>>({});
  const [organizationId, setOrganizationId] = useState('');
  const [transfer, setTransfer] = useState<TransferRequest | null>(null);
  const transferEpoch = useRef(0);
  useEffect(() => {
    setTransfer(null);
    transferEpoch.current++;
  }, [userId, organizationId, active]);
  const [libraryPage, setLibraryPage] = useState(firstPage);
  const [organizationTemplates, setOrganizationTemplates] = useState<OrganizationWorkflowSummary[]>([]);
  const [selectedOrganizationTemplateId, setSelectedOrganizationTemplateId] = useState('');
  const [selectedRun, setSelectedRun] = useState(''), [artifactId, setArtifactId] = useState(''), [runsPage, setRunsPage] = useState(1);
  const mounted = useRef(false), starting = useRef(false), dirtyRef = useRef(false), inputGeneration = useRef(0), inputFile = useRef<HTMLInputElement>(null);
  const workflowFile = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let current = true;
    setOrganizationTemplates([]);
    setSelectedOrganizationTemplateId('');
    if (!organizationId || !userId) return () => { current = false; };
    void listOrganizationWorkflows(Number(organizationId), libraryPage).then(items => {
      if (current) setOrganizationTemplates(items);
    }).catch(() => {
      if (current) { setOrganizationTemplates([]); setError('无法读取组织模板，请检查成员资格或重新搜索。'); }
    });
    return () => { current = false; };
  }, [organizationId, userId, libraryPage]);
  dirtyRef.current = dirty && (draftPending || store.workflowDraftSaving || Boolean(store.storageError));
  useEffect(() => {
    mounted.current = true;
    const warn = (event: BeforeUnloadEvent) => { if (dirtyRef.current) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload', warn);
    return () => { mounted.current = false; window.removeEventListener('beforeunload', warn); };
  }, []);
  const account = store.accountModel ?? store.standaloneVision;
  const accountOption = store.accountModel ? <option value={ACCOUNT_MODEL_ID}>账号云端模型 · {store.accountModel.model}</option>
    : store.standaloneVision ? <option value={ACCOUNT_MODEL_ID}>账号视觉模型 · {store.standaloneVision.visionModel}（仅图文）</option> : null;
  const chosen = profileId || store.profiles[0]?.id || (account ? ACCOUNT_MODEL_ID : '');
  const usesModel = draft.nodes.some(isWorkflowModelNode);
  const missingFiles = draft.nodes.filter(isFileNode).filter(node => !input.files?.some(f => f.nodeId === node.id && f.kind === node.kind));
  const routeId = (node: WorkflowNode) => node.profileId || chosen;
  const routes = draft.nodes.filter(isWorkflowModelNode).map(n => {
    const id = routeId(n), profile = store.profiles.find(p => p.id === id);
    const vision = fileInputs(draft, n.id).some(source => source.kind === 'input_image');
    const model = id === ACCOUNT_MODEL_ID ? (vision ? account?.visionModel : store.accountModel?.model) : profile?.model;
    const label = id === ACCOUNT_MODEL_ID ? '账号云端' : profile ? profile.name + (profile.mode === 'local' ? ' · 本机' : profile.mode === 'direct' ? ' · 直连' : ' · 中转') : '';
    return { nodeId: n.id, id, profile, vision, destination: model ? label + ' · ' + model : undefined };
  });
  const cloud = draft.nodes.some(n => n.agent?.capabilities?.some(r => r.kind === 'mcp')) || routes.some(({ id, profile }) => id === ACCOUNT_MODEL_ID || ['relay', 'direct'].includes(profile?.mode || ''));
  const signature = JSON.stringify([routes, account]);
  useEffect(() => { setConsent(false); setScheduleConsent({}); setResumeConsent(false); }, [signature, active, currentUser, store.profiles]);
  const node = draft.nodes.find(n => n.id === selected);
  const inputs = node ? fileInputs(draft, node.id) : [];
  const formats = inputs.length === 1 ? formatsFor(inputs[0]) : [];
  function movePageSource(index: number, delta: number) {
    const edges = [...draft.edges];
    const positions = edges.flatMap((edge, i) => edge.to === node?.id ? [i] : []);
    const first = positions[index], second = positions[index + delta];
    [edges[first], edges[second]] = [edges[second], edges[first]];
    change({ ...draft, edges });
  }
  const runs = store.taskRuns.filter(t => t.type === 'workflow.run');
  useEffect(() => {
    if (!focus) return;
    const index = useWorkbenchStore.getState().taskRuns.filter(t => t.type === 'workflow.run').findIndex(t => t.id === focus.id);
    if (index < 0) return;
    setRunsPage(Math.floor(index / RUNS_PER_PAGE) + 1); setSelectedRun(focus.id); setArtifactId('');
  }, [focus]);
  const runsPageCount = Math.max(1, Math.ceil(runs.length / RUNS_PER_PAGE));
  const currentRunsPage = Math.min(runsPage, runsPageCount);
  const pageRuns = runs.slice((currentRunsPage - 1) * RUNS_PER_PAGE, currentRunsPage * RUNS_PER_PAGE);
  const run = pageRuns.find(t => t.id === selectedRun) ?? pageRuns[0];
  const canResumeRun = Boolean(run && run.status !== 'running' && (
    ['failed', 'interrupted', 'cancelled'].includes(run.status)
    || run.toolRunIds.some(id => {
      const step = store.toolRuns.find(item => item.id === id);
      return step && (['failed', 'interrupted', 'cancelled'].includes(step.status) || step.finishReason && step.finishReason !== 'stop');
    })
  ));
  const taskNavigation = useTaskNavigation(run?.id);
  const ordered = run?.workflow ? workflowOrder(run.workflow.definition) : [];
  const firstIncomplete = ordered.findIndex(n => !store.toolRuns.some(t => t.taskId === run?.id && t.workflowNodeId === n.id
    && !t.callId && t.status === 'succeeded' && t.result && (!t.finishReason || t.finishReason === 'stop')));
  const runNeedsCloud = Boolean(run && ordered.slice(Math.max(firstIncomplete, 0)).some(n => {
    if (n.agent?.capabilities?.some(resource => resource.kind === 'mcp')) return true;
    if (!isWorkflowModelNode(n)) return false;
    const id = n.profileId || run.profileId;
    return id === ACCOUNT_MODEL_ID || ['relay', 'direct'].includes(store.profiles.find(p => p.id === id)?.mode || '');
  }));
  const resumeSignature = JSON.stringify([run?.id, run?.workflow?.definition, run?.profileId, store.profiles, account]);
  useEffect(() => { setResumeConsent(false); }, [resumeSignature]);
  const artifact = store.artifacts.find(a => a.id === artifactId && run?.artifactIds.includes(a.id)) ?? store.artifacts.find(a => run?.artifactIds.includes(a.id));
  const organization = organizations.find(item => item.id === Number(organizationId));
  const selectedTemplate = organizationTemplates.find(item => item.id === selectedOrganizationTemplateId && item.organizationId === organization?.id);
  const toReview = draft.nodes.filter(reviewRequired);
  const canManageSelectedTemplate = Boolean(selectedTemplate && (
    currentUser?.is_superuser || selectedTemplate.ownerId === userId
    || organizations.find(item => item.id === Number(organizationId))?.role === 'org_admin'
  ));
  function change(next: WorkflowDefinition) { setDraft(next); setDirty(true); setDraftPending(stageDraft(next) === false); setConsent(false); setNotice(''); }
  function patchNode(id: string, patch: Partial<WorkflowNode>) { change({ ...draft, nodes: draft.nodes.map(n => n.id === id ? { ...n, ...patch } : n) }); }
  const [inputSession, setInputSession] = useState(0);
  function resetInput(next: WorkflowInput = { reference: '', csv: '' }) {
    workbook.reset(); setSheetNotice(''); setInputSession(value => value + 1);
    inputGeneration.current++; setInput(next); setInputSheet(''); setInputError(''); setConsent(false); setScheduleConsent({});
  }
  function changeFile(nodeId: string, file?: WorkflowFile) {
    setInput(current => ({ ...current, files: [...(current.files ?? []).filter(item => item.nodeId !== nodeId), ...(file ? [file] : [])] }));
    setConsent(false); setScheduleConsent({}); setError('');
  }
  function removeNode(id: string) {
    setInput(current => ({ ...current, files: current.files?.filter(f => f.nodeId !== id), triggerNodeId: current.triggerNodeId === id ? undefined : current.triggerNodeId }));
    if (from === id) { setFrom(''); setEdgeWhen(''); }
    if (to === id) setTo('');
    change(pruneAgentStepBindings({ ...draft, nodes: draft.nodes.filter(item => item.id !== id), edges: draft.edges.filter(edge => edge.from !== id && edge.to !== id) }));
    setSelected('');
  }
  async function importInputFile(file?: File) {
    if (!file) return;
    const epoch = ++inputGeneration.current, current = workbook.capture();
    setConsent(false); setScheduleConsent({}); setInputError('');
    try {
      if (!file.size) throw new Error('请选择非空 CSV 或 XLSX 文件。');
      let csv: string, sheetName = '', notice = '';
      if (/\.csv$/i.test(file.name)) {
        workbook.reset();
        if (file.size > 400000) throw new Error('CSV 文件不能超过 400 KB。');
        csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
      } else if (/\.xlsx$/i.test(file.name)) {
        const parsed = await workbook.pick(file);
        if (!parsed || !current() || epoch !== inputGeneration.current) return;
        csv = parsed.csv; sheetName = parsed.sheetName; notice = parsed.notice || '';
      } else throw new Error('仅支持 UTF-8 CSV 或 XLSX 文件。');
      if (!current() || epoch !== inputGeneration.current) return;
      parseChartCsv(csv, true); setSheetNotice(notice);
      setInput(current => ({ ...current, csv })); setInputSheet(sheetName); setInputError(''); setConsent(false); setScheduleConsent({});
    } catch (e) {
      if (current() && epoch === inputGeneration.current) setInputError(e instanceof Error ? e.message : '无法读取 CSV 或 XLSX 文件。');
    }
  }
  async function importDefinition(file?: File) {
    if (!file || busy) return;
    const epoch = ++transferEpoch.current;
    setBusy(true); setError(''); setNotice('');
    try {
      if (!file.size || file.size > MAX_WORKFLOW_FILE_BYTES) throw new Error('工作流文件须为非空 JSON，且不能超过 512 KiB。');
      const imported = readWorkflowFile(await file.text());
      if (!mounted.current || epoch !== transferEpoch.current) return;
      if (imported.version !== WORKFLOW_VERSION || imported.definition.nodes.some(node => dependencies(node).length || reviewRequired(node))) {
        setTransfer({ ...imported, purpose: 'file', userId, organizationId: null });
      } else loadCopy(imported.definition, '定义');
    } catch (e) {
      if (mounted.current && epoch === transferEpoch.current) setError(e instanceof Error ? e.message : '无法导入工作流定义。');
    } finally { if (mounted.current) setBusy(false); }
  }
  function exportDefinition() {
    try {
      if (!draft.revision) throw new Error('请先保存工作流定义再导出。');
      if (draft.nodes.some(node => node.agent || node.fn || node.bindings) && !window.confirm('导出的工作流可能包含智能体指令、工具代码、固定输入和字段契约。请确认这些内容适合保存或分享；模型连接和运行历史不会导出。')) return;
      const text = exportWorkflowDefinition(draft), url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `geiit-workflow-${draft.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 64) || 'definition'}.json`; anchor.click(); URL.revokeObjectURL(url);
      setNotice('工作流定义已导出；节点模型连接不会写入文件。'); setError('');
    } catch (e) { setError(e instanceof Error ? e.message : '无法导出工作流定义。'); }
  }
  function load(definition: WorkflowDefinition) {
    if (dirty && !window.confirm('放弃尚未保存的工作流修改？')) return;
    if (store.workflowDraft) void clearDraft().catch(e => { if (mounted.current) setError(e instanceof Error ? e.message : '无法清除工作流草稿。'); });
    resetInput(); setDraft(clone(definition)); setSelected(definition.nodes[0]?.id || ''); setDirty(false); setDraftPending(false); setFrom(''); setTo(''); setEdgeWhen(''); setConsent(false); setError(''); setNotice(''); taskNavigation.showInput();
  }
  function inspectDependencies() {
    try {
      setTransfer({ purpose: 'repair', userId, organizationId: null, definition: validateWorkflow(draft), version: WORKFLOW_VERSION });
      setError(''); setNotice('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '请先检查工作流。'); }
  }
  async function openTransfer(purpose: 'publish' | 'organization') {
    if (busy || transfer) return;
    if (!organization) { setError('请先选择当前可访问的组织。'); return; }
    if ((purpose === 'organization' || selectedOrganizationTemplateId) && !selectedTemplate) { setError('请重新选择组织工作流模板。'); return; }
    if (purpose === 'publish' && (!draft.revision || dirty || (selectedTemplate && !canManageSelectedTemplate))) {
      setError('请先保存当前工作流，并确认可管理目标模板。'); return;
    }
    const epoch = ++transferEpoch.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const item = purpose === 'organization' ? await getOrganizationWorkflow(organization.id, selectedTemplate!.id) : null;
      if (!mounted.current || epoch !== transferEpoch.current) return;
      if (item && (item.organizationId !== organization.id || item.id !== selectedTemplate!.id || item.updatedAt !== selectedTemplate!.updatedAt)) {
        throw new Error('模板已经变化，请重新搜索后选择最新版本。');
      }
      const source = item ? readWorkflowFile(JSON.stringify(item.definition))
        : { definition: validateWorkflow(draft), version: WORKFLOW_VERSION };
      setTransfer({ purpose, ...source, userId, organizationId: organization.id, organizationName: organization.name,
        templateId: selectedTemplate?.id, templateName: selectedTemplate?.name });
      setError(''); setNotice('');
    } catch (reason) {
      if (mounted.current && epoch === transferEpoch.current) setError((reason as { status?: number })?.status
        ? '无法读取模板。请检查组织成员资格，重新搜索后再试。' : reason instanceof Error ? reason.message : '无法读取工作流。');
    } finally { if (mounted.current) setBusy(false); }
  }
  function loadCopy(imported: WorkflowDefinition, label: string) {
    if (dirty && !window.confirm('放弃当前未保存的工作流修改并载入新草稿？')) return;
    resetInput(); change(imported); setProfileId(''); setSelected(imported.nodes[0]?.id || '');
    setFrom(''); setTo(''); setEdgeWhen(''); setTransfer(null);
    setNotice(label + '已校验并载入本机草稿。请重新确认模型连接、文件和函数，保存后才能运行。');
    setError(''); taskNavigation.showInput();
  }
  async function acceptTransfer(copy: WorkflowDefinition) {
    if (!transfer || busy || transfer.userId !== userId) return;
    if (transfer.purpose === 'repair') {
      setTransfer(null);
      if (JSON.stringify(draft) !== JSON.stringify(transfer.definition)) { setError('编辑内容已变化，请重新核对依赖。'); return; }
      change(copy); setScheduleConsent({}); setError('');
      setNotice('已应用到当前草稿，请核对步骤并保存工作流。');
      return;
    }
    if (transfer.purpose === 'file') { loadCopy(copy, '定义'); return; }
    if (!organization || organization.id !== transfer.organizationId || selectedTemplate?.id !== transfer.templateId) {
      setTransfer(null); setError('组织或模板已变化，请重新检查。'); return;
    }
    if (transfer.purpose === 'organization') { loadCopy(copy, '组织模板'); return; }
    if (!draft.revision || dirty || draft.id !== copy.id || draft.revision !== copy.revision
        || (selectedTemplate && !canManageSelectedTemplate)) {
      setTransfer(null); setError('当前工作流或权限已变化，请重新保存并检查。'); return;
    }
    const epoch = ++transferEpoch.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const definition = JSON.parse(exportWorkflowDefinition(copy)) as unknown;
      const saved = selectedTemplate
        ? await updateOrganizationWorkflow(selectedTemplate, copy.name.trim(), definition)
        : await publishOrganizationWorkflow(organization.id, copy.name.trim(), definition);
      if (!mounted.current || epoch !== transferEpoch.current) return;
      setOrganizationTemplates(items => [saved, ...items.filter(item => item.id !== saved.id)]);
      setSelectedOrganizationTemplateId(saved.id); setTransfer(null);
      setNotice(selectedTemplate ? '组织工作流模板已更新。' : '工作流已发布到组织共享模板。');
    } catch (reason) {
      if (!mounted.current || epoch !== transferEpoch.current) return;
      const status = (reason as { status?: number })?.status;
      if ((reason as { detail?: string })?.detail === 'workflow_template_changed') {
        setTransfer(null); setError('其他成员已更新模板。请重新搜索并检查最新版本，当前工作流已保留。'); return;
      }
      setError(status && [403, 404, 409, 422].includes(status)
        ? '组织权限、模板或依赖版本不再匹配，请重新核对依赖或刷新组织模板。'
        : reason instanceof Error ? reason.message : '无法发布组织工作流。');
    } finally { if (mounted.current) setBusy(false); }
  }
  async function deleteOrganizationTemplate() {
    if (!selectedTemplate || !canManageSelectedTemplate || !window.confirm('删除此组织工作流模板？组织成员之后将无法载入它。')) return;
    const epoch = ++transferEpoch.current;
    setBusy(true); setError('');
    try {
      await deleteOrganizationWorkflow(selectedTemplate);
      if (!mounted.current || epoch !== transferEpoch.current) return;
      setOrganizationTemplates(items => items.filter(item => item.id !== selectedOrganizationTemplateId));
      setSelectedOrganizationTemplateId('');
      setNotice('组织工作流模板已删除。');
    } catch {
      if (mounted.current && epoch === transferEpoch.current) setError('无法删除，请检查权限并重新搜索最新模板。');
    } finally { if (mounted.current) setBusy(false); }
  }
  async function save() {
    setBusy(true); setError('');
    try { const saved = await store.saveWorkflow(draft); if (mounted.current) { setDraft(clone(saved)); setDirty(false); setDraftPending(false); setNotice(`工作流已加密保存 · 修订 ${saved.revision}`); } }
    catch (e) {
      if (mounted.current) {
        // A storage failure can leave the valid new revision in memory. Keep it
        // editable and let retryStorage persist it without a second execution.
        const current = useWorkbenchStore.getState().workflows.find(d => d.id === draft.id);
        if (current && current.revision === draft.revision + 1 && JSON.stringify(current.nodes) === JSON.stringify(draft.nodes) && JSON.stringify(current.edges) === JSON.stringify(draft.edges) && current.name === draft.name.trim()) setDraft(clone(current));
        setError(e instanceof Error ? e.message : '保存失败。');
      }
    } finally { if (mounted.current) setBusy(false); }
  }
  function connectEdge(edge: WorkflowDefinition['edges'][number]) {
    try {
      const source = draft.nodes.find(n => n.id === edge.from);
      const nodes = draft.nodes.map(target => {
        if (!source || target.id !== edge.to) return target;
        if (source.kind === 'input_table' && ['render_chart', 'inspect_csv'].includes(target.kind)) {
          return { ...target, tablePort: { nodeId: source.id, path: '' } };
        }
        const choices = formatsFor(source);
        if (target.kind === 'export_file' && choices.length && !choices.includes(target.exportFormat!)) return { ...target, exportFormat: choices[0] };
        return target;
      });
      const next = { ...draft, nodes, edges: [...draft.edges, edge] };
      validateWorkflow(next, true); change(next); setError(''); setEdgeWhen('');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法连接。'); }
  }
  function connect() { connectEdge({ from, to, ...(edgeWhen ? { when: edgeWhen } : {}) }); }
  function autoLayout() {
    try { change(autoLayoutWorkflow(draft)); setError(''); setNotice('步骤已按依赖层级自动排列；点击保存工作流后生效。'); }
    catch (e) { setError(e instanceof Error ? e.message : '无法自动排列步骤，请先修复工作流连线。'); }
  }
  async function start() {
    if (starting.current || workbook.pending) return;
    starting.current = true; setError(''); setSelectedRun(''); setArtifactId(''); setRunsPage(1);
    const allowed = consent; setConsent(false);
    try { const id = await store.startWorkflow(draft.id, draft.revision, input, chosen, allowed); if (mounted.current) setSelectedRun(id); }
    catch (e) { if (mounted.current) setError(e instanceof Error ? e.message : '工作流执行失败。'); }
    finally { starting.current = false; }
  }
  async function resume(taskId: string, fromNodeId?: string) {
    if (starting.current) return;
    const source = runs.find(item => item.id === taskId);
    if (!source || source.status === 'running') return;
    if (runNeedsCloud && !resumeConsent) { setError('续跑云端步骤前请先确认本次授权。'); return; }
    starting.current = true; setError(''); setNotice('');
    const allowed = runNeedsCloud && resumeConsent; setResumeConsent(false);
    setSelectedRun(''); setArtifactId(''); setRunsPage(1);
    try {
      const id = await store.resumeWorkflow(taskId, fromNodeId, allowed);
      if (mounted.current) { setSelectedRun(id); setArtifactId(''); setNotice('已创建新的续跑记录；原运行记录和成果保持不变。'); }
    } catch (e) { if (mounted.current) { setSelectedRun(useWorkbenchStore.getState().taskRuns.find(t => t.resumedFromTaskId === taskId)?.id || taskId); setError(e instanceof Error ? e.message : '工作流续跑失败。'); } }
    finally { starting.current = false; }
  }
  async function addNodeSchedule(node: WorkflowNode) {
    if (!node.trigger || node.trigger.kind === 'manual') return;
    try { await store.saveWorkflowSchedule({ id: crypto.randomUUID(), workflowId: draft.id, workflowRevision: draft.revision,
      kind: node.trigger.kind, ...(node.trigger.kind === 'interval' ? { intervalMinutes: node.trigger.intervalMinutes } : { eventName: node.trigger.eventName }),
      input: { ...input, triggerNodeId: node.id }, profileId: chosen, enabled: true, status: 'enabled', updatedAt: new Date().toISOString(),
      ...(node.trigger.kind === 'interval' ? { nextRunAt: new Date(Date.now() + (node.trigger.intervalMinutes ?? 60) * 60000).toISOString() } : {}) }); setNotice('节点触发器已保存。'); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '无法添加触发器。'); }
  }
  async function updatePausedSchedule(item: WorkflowSchedule) {
    setBusy(true); setError(''); setScheduleConsent({});
    try {
      await store.saveWorkflowSchedule({ ...item, workflowRevision: draft.revision, profileId: chosen,
        input,
        enabled: false, status: 'paused', lastError: undefined, nextRunAt: undefined });
      setNotice('已更新触发器修订、入口、输入和模型。待处理事件保留，恢复后才会执行。');
    } catch (e) { setError(e instanceof Error ? e.message : '无法更新触发器。'); }
    finally { setBusy(false); }
  }
  async function addSchedule() {
    if (!draft.revision) { setError('请先保存工作流，再添加触发器。'); return; }
    try {
      const minutes = Number(scheduleMinutes);
      await store.saveWorkflowSchedule({ id: crypto.randomUUID(), workflowId: draft.id, workflowRevision: draft.revision,
        kind: scheduleKind, ...(scheduleKind === 'interval' ? { intervalMinutes: minutes } : { eventName: scheduleEvent.trim(), eventInput, coalesce }),
        input, profileId: chosen, enabled: true, status: 'enabled', updatedAt: new Date().toISOString() });
      setNotice(scheduleKind === 'interval' ? '定时触发已保存；仅在客户端开启且密钥库解锁时执行。' : '事件触发已保存；事件到达后仍需客户端开启且密钥库解锁。'); setError('');
    } catch (e) { setError(e instanceof Error ? e.message : '无法保存触发器。'); }
  }
  return <section aria-label="可视化工作流" className="min-h-0 min-w-0 flex-1 overflow-auto p-4 sm:p-6"><div className="mx-auto max-w-6xl space-y-5">
    <div className="flex items-center gap-1"><h1 className="text-xl font-semibold">可视化工作流</h1><Hint label="长任务流程">连接智能体、函数、判断和触发节点，将前置结果传给后续步骤。绑定的 MCP 可能访问本机或外部系统。运行时按节点显示的数据范围发起调用；含本机 MCP 的流程只支持手动运行。</Hint></div>
      <TaskNavigation hasTask={Boolean(run)} onResult={taskNavigation.showResult} onInput={taskNavigation.showInput} inputLabel="工作流设置 / 本次运行输入" />
    {notice && <p role="status" className="text-sm">{notice}</p>}{error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {store.storageError && <button className="work-command" onClick={() => void store.retryStorage().then(() => { if (mounted.current) { setNotice('本机保存已重试；页面未提交的修改仍需点击保存工作流。'); } }).catch(e => { if (mounted.current) setError(e.message); })}>重试本机保存</button>}
      <div ref={taskNavigation.resultRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20">
    <section aria-label="工作流运行历史" className="flex flex-col gap-3 border-t border-line pt-4"><h2 className="font-semibold">运行历史</h2>
      <label className="work-label">选择工作流运行<select aria-label="选择工作流运行" className="work-input" value={run?.id || ''} onChange={e => { setSelectedRun(e.target.value); setArtifactId(''); taskNavigation.showResult(); }}>{!runs.length && <option value="">暂无记录</option>}{pageRuns.map(r => <option key={r.id} value={r.id}>{r.title} · 修订 {r.workflow?.definition.revision} · {statuses[r.status]} · {new Date(r.createdAt).toLocaleString()}</option>)}</select></label>
      {runs.length > RUNS_PER_PAGE && <nav aria-label="工作流运行历史分页" className="flex flex-wrap items-center gap-2 text-sm"><span>第 {currentRunsPage} / {runsPageCount} 页 · 共 {runs.length} 条</span><button className="work-command" disabled={currentRunsPage <= 1} onClick={() => { setRunsPage(currentRunsPage - 1); setSelectedRun(''); setArtifactId(''); }}>上一页运行</button><button className="work-command" disabled={currentRunsPage >= runsPageCount} onClick={() => { setRunsPage(currentRunsPage + 1); setSelectedRun(''); setArtifactId(''); }}>下一页运行</button></nav>}
      {run && <><p className="font-medium">{statuses[run.status]} · {run.artifactIds.length} 个成果</p>{run.error && <p className="text-sm text-danger">{run.error}</p>}{run.summary && <p className="text-sm">{run.summary}</p>}
        {!!run.workflow?.input.files?.length && <p className="break-all text-xs text-ink-secondary">原输入快照 · {run.workflow.input.files.map(fileName).join('、')}</p>}
        {run.status === 'running' && <ModelProgress owner={'task:' + run.id} />}
        <div className="flex flex-wrap gap-2">{run.status === 'running' ? <button className="work-command" onClick={() => store.cancelTask(run.id)}>停止工作流</button> : <>
          {canResumeRun && runNeedsCloud && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={resumeConsent} onChange={e => setResumeConsent(e.target.checked)} />确认续跑时重新向云端模型发送步骤内容及连入的原输入，并允许绑定MCP服务按映射输入执行</label>}
          {(run.status === 'failed' || run.status === 'interrupted' || run.status === 'cancelled') && <>
            <button className="work-command bg-brand text-white" onClick={() => void resume(run.id)}>从失败步骤继续</button>
          </>}
          <button className="work-command" disabled={busy || !!transfer} onClick={() => { if (run.workflow) { if (dirty && !window.confirm('放弃尚未保存修改并复制历史快照？')) return; const copy = { ...clone(run.workflow.definition), id: crypto.randomUUID(), revision: 0, updatedAt: new Date().toISOString() }; change(copy); resetInput(structuredClone(run.workflow.input)); setFrom(''); setTo(''); setEdgeWhen(''); setProfileId(run.profileId); setConsent(false); setSelected(copy.nodes[0]?.id || ''); taskNavigation.showInput(); setNotice('已复制历史快照；保存后可作为新任务重新运行，可能再次计费。'); } }}>复制快照为新工作流</button>
          <button className="work-command" onClick={() => { if (window.confirm('删除本次运行和成果？工作流定义保留。')) void store.removeTask(run.id).catch(e => { if (mounted.current) setError(e.message); }); }}>删除运行</button>
        </>}</div>
        {run.status === 'running' && store.generationPreviews[run.id] && <GenerationPreview value={store.generationPreviews[run.id]} label="工作流模型生成预览" />}
        <ol aria-label="工作流执行过程" className={run.status === 'running' ? 'order-1 space-y-2' : 'order-2 space-y-2'}>{run.toolRunIds.map(id => store.toolRuns.find(t => t.id === id)).filter(Boolean).map(t => <li className="rounded border border-line p-3 text-sm" key={t!.id}><details><summary>{run.workflow?.definition.nodes.find(n => n.id === t!.workflowNodeId)?.title || t!.tool} · {statuses[t!.status]}</summary>{t!.warnings?.map((warning, i) => <p key={i}>{warning}</p>)}{t!.finishReason && <p>{finishLabel(t!.finishReason)}</p>}{t!.error && <p>{t!.error}</p>}{t!.result && <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">{t!.result}</pre>}</details>{t!.workflowNodeId && (t!.status === 'failed' || t!.status === 'interrupted' || t!.status === 'cancelled' || t!.finishReason && t!.finishReason !== 'stop') && run.status !== 'running' && <button className="work-command mt-2" onClick={() => void resume(run.id, t!.workflowNodeId)}>重试此步骤并继续</button>}</li>)}</ol>
        <div className={run.status === 'running' ? 'order-2 space-y-3' : 'order-1 space-y-3'}>
        {run.status !== 'running' && <WorkflowFiles task={run} steps={store.toolRuns} />}
        {!!run.artifactIds.length && <label className="work-label">选择工作流成果<select aria-label="选择工作流成果" className="work-input" value={artifact?.id || ''} onChange={e => setArtifactId(e.target.value)}>{store.artifacts.filter(a => run.artifactIds.includes(a.id)).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>}
        {artifact && <ToolArtifact key={artifact.id} artifact={artifact} running={run.status === 'running'} />}
        </div>
      </>}
    </section>
      </div>
      <div ref={taskNavigation.inputRef} tabIndex={-1} className="scroll-mt-28 outline-none sm:scroll-mt-20 space-y-5">
    <div className="flex flex-wrap items-end gap-3">
      <label className="work-label min-w-0 flex-1">已保存工作流<select aria-label="已保存工作流" className="work-input" value={store.workflows.some(d => d.id === draft.id) ? draft.id : ''} disabled={busy || !!transfer} onChange={e => { const saved = store.workflows.find(d => d.id === e.target.value); if (saved) load(saved); }}><option value="">未保存</option>{store.workflows.map(d => <option key={d.id} value={d.id}>{d.name} · 修订 {d.revision}</option>)}</select></label>
      <button className="work-command" disabled={busy || !!transfer} onClick={() => load(newWorkflow())}>新建工作流</button>
      <button className="work-command" disabled={busy || !!transfer} onClick={() => workflowFile.current?.click()}><FileUp size={16} />导入定义</button>
      <input ref={workflowFile} hidden type="file" accept=".json,application/json" aria-label="选择工作流定义 JSON" onChange={e => { void importDefinition(e.target.files?.[0]); e.target.value = ''; }} />
      <button className="work-command" disabled={busy || dirty || !!transfer || !draft.revision} onClick={exportDefinition}><Download size={16} />导出定义</button>
      {draft.nodes.some(n => dependencies(n).length > 0) && <button type="button" className="work-command" disabled={busy || !!transfer}
        onClick={inspectDependencies}>核对与替换依赖</button>}
      <button className="work-command" disabled={busy || !!transfer || !draft.revision} onClick={() => { if (window.confirm('删除此工作流定义？已运行任务与成果会保留。')) { setBusy(true); void store.removeWorkflow(draft.id, draft.revision).then(() => { if (mounted.current) { resetInput(); setDraft(newWorkflow()); setDirty(false); setFrom(''); setTo(''); setEdgeWhen(''); } }).catch(e => { if (mounted.current) setError(String(e.message)); }).finally(() => { if (mounted.current) setBusy(false); }); } }}>删除定义</button>
    </div>
    {!transfer && organizations.length > 0 && <section className="grid gap-3 border-t border-line pt-4 sm:grid-cols-[minmax(180px,1fr)_minmax(200px,1fr)_auto_auto]" aria-label="组织工作流共享">
      {organizationId && <div className="sm:col-span-full"><LibrarySearch key={organizationId} page={libraryPage} count={organizationTemplates.length} disabled={busy} onLoad={setLibraryPage} /></div>}
      <label className="work-label">组织<select aria-label="工作流共享组织" className="work-input" value={organizationId} disabled={busy} onChange={event => { setLibraryPage(firstPage); setOrganizationId(event.target.value); }}><option value="">选择组织</option>{organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}</select></label>
      <label className="work-label">组织模板<select aria-label="组织工作流模板" className="work-input" value={selectedOrganizationTemplateId} onChange={event => setSelectedOrganizationTemplateId(event.target.value)} disabled={busy || !organizationId}><option value="">新模板</option>{organizationTemplates.slice(0, pageSize).map(item => <option key={item.id} value={item.id}>{item.name}{item.ownerId === userId ? ' · 我创建' : ''}</option>)}</select></label>
      <button className="work-command self-end" disabled={busy || !organization || !draft.revision || dirty || Boolean(selectedOrganizationTemplateId && !canManageSelectedTemplate)} onClick={() => openTransfer('publish')}>{selectedOrganizationTemplateId ? '更新组织模板' : '发布到组织'}</button>
      <div className="flex gap-2 self-end"><button className="work-command" disabled={busy || !organization || !selectedTemplate} onClick={() => openTransfer('organization')}>载入组织模板</button>{selectedOrganizationTemplateId && canManageSelectedTemplate && <button className="work-command" disabled={busy} onClick={() => void deleteOrganizationTemplate()}>删除</button>}</div>
    </section>}
    {transfer && <WorkflowTransferPanel request={transfer} busy={busy} onAccept={copy => void acceptTransfer(copy)}
      onCancel={() => { setTransfer(null); setError(''); }} />}
    <fieldset disabled={busy || !!transfer} className="min-w-0 space-y-4">
      <label className="work-label">工作流名称<input className="work-input" maxLength={100} value={draft.name} onChange={e => change({ ...draft, name: e.target.value })} /></label>
      <div className="flex flex-wrap gap-2">{(Object.entries(NODE_LABELS) as [WorkflowNodeKind, string][]).map(([kind, label]) => <button key={kind} className="work-command" disabled={draft.nodes.length >= 12} onClick={() => { const next = newWorkflowNode(kind, draft.nodes.length); change({ ...draft, nodes: [...draft.nodes, next] }); setSelected(next.id); }}>添加{label}</button>)}</div>
      <WorkflowCanvas definition={draft} selected={selected} onSelect={setSelected} onMove={(id, x, y) => patchNode(id, { x, y })} onAutoLayout={autoLayout} onConnect={connectEdge} onDisconnect={edge => change(pruneAgentStepBindings({ ...draft, edges: draft.edges.filter(e => e !== edge) }))} />
      {node && <section className="grid min-w-0 gap-3 rounded border border-line p-4 sm:grid-cols-2" aria-label="步骤配置">
        <label className="work-label">步骤标题<input className="work-input" value={node.title} maxLength={80} onChange={e => patchNode(node.id, { title: e.target.value })} /></label>
        <button className="work-command justify-self-start self-end" onClick={() => removeNode(node.id)}>删除步骤及连线</button>
        {['inspect_csv','render_chart'].includes(node.kind) && <>
          <label className="work-label">表格来源<select className="work-input" value={node.tablePort?.nodeId ?? ''} onChange={e => patchNode(node.id, { tablePort: e.target.value ? { nodeId:e.target.value, path:'' } : undefined })}>
            <option value="">任务输入 CSV</option>{draft.nodes.filter(n => draft.edges.some(edge => edge.from === n.id && edge.to === node.id)).map(n => <option key={n.id} value={n.id}>{n.title}</option>)}
          </select></label>
          {draft.edges.some(edge => edge.to === node.id && edge.when) && <p className="text-xs text-ink-secondary">判断分支命中后才会读取此步骤所选的表格数据。普通连线请明确选为表格来源。</p>}
          {node.tablePort && <label className="work-label">CSV 或明细数组路径<input className="work-input" value={node.tablePort.path} placeholder="例如 result.rows，留空使用整个结果" maxLength={240} onChange={e => patchNode(node.id, { tablePort: { nodeId:node.tablePort!.nodeId, path:e.target.value } })} /></label>}
        </>}
        {node.kind === 'create_document' || node.kind === 'function' || isWorkflowModelNode(node) ? <>
          {isWorkflowModelNode(node) && <label className="work-label sm:col-span-2">此步骤模型连接<select aria-label="此步骤模型连接" className="work-input" value={node.profileId || ''} onChange={e => patchNode(node.id, { profileId: e.target.value || undefined })}><option value="">使用工作流默认模型 · {store.profiles.find(p => p.id === chosen)?.name || (chosen === ACCOUNT_MODEL_ID ? '账号云端模型' : '未选择')}</option>{store.profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}{accountOption}</select></label>}
          {node.kind === 'function' && <FunctionNodeFields key={node.id} node={node} onChange={patch => patchNode(node.id, patch)} />}
          {['agent', 'agent_condition', 'function'].includes(node.kind) ? <AgentNodeFields node={node} definition={draft} agents={store.agents} onChange={patch => patchNode(node.id, patch)} /> : <>
            <label className="work-label sm:col-span-2">{isWorkflowModelNode(node) ? '步骤生成要求' : 'Markdown 正文'}<textarea aria-label={isWorkflowModelNode(node) ? '步骤生成要求' : 'Markdown 正文'} className="work-input min-h-28" maxLength={isWorkflowModelNode(node) ? 10000 : 50000} value={node.text} onChange={e => patchNode(node.id, { text: e.target.value })} /></label>
            <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={node.includeInputs} onChange={e => patchNode(node.id, { includeInputs: e.target.checked })} />{isWorkflowModelNode(node) ? '包含本次参考材料与 CSV；连入的步骤结果也会发送给模型' : '附加本次参考材料；连入的步骤结果总会附加到正文'}</label>
          </>}
          {node.kind === 'loop' && <>
            <label className="work-label">最多迭代轮数<input aria-label="循环最大轮数" className="work-input" type="number" min={1} max={5} value={node.loop?.maxIterations ?? 3} onChange={e => patchNode(node.id, { loop: { maxIterations: Math.max(1, Math.min(5, Number(e.target.value) || 1)), stopWhen: node.loop?.stopWhen ?? '' } })} /></label>
            <label className="work-label">提前停止标记<input aria-label="循环停止标记" className="work-input" maxLength={1000} value={node.loop?.stopWhen ?? ''} onChange={e => patchNode(node.id, { loop: { maxIterations: node.loop?.maxIterations ?? 3, stopWhen: e.target.value } })} /></label>
          </>}
        </> : node.kind === 'trigger' ? <>
          <label className="work-label">触发方式<select aria-label="节点触发方式" className="work-input" value={node.trigger?.kind ?? 'manual'} onChange={e => patchNode(node.id, { trigger: e.target.value === 'interval' ? { kind: 'interval', intervalMinutes: 60 } : e.target.value === 'event' ? { kind: 'event', eventName: 'reference.added' } : { kind: 'manual' } })}><option value="manual">手动启动</option><option value="interval">定时间隔</option><option value="event">应用事件</option></select></label>
          {node.trigger?.kind === 'interval' && <label className="work-label">间隔分钟<input className="work-input" type="number" min={5} max={43200} value={node.trigger.intervalMinutes} onChange={e => patchNode(node.id, { trigger: { kind: 'interval', intervalMinutes: Number(e.target.value) } })} /></label>}
          {node.trigger?.kind === 'event' && <label className="work-label">事件名称<input className="work-input" maxLength={100} value={node.trigger.eventName} onChange={e => patchNode(node.id, { trigger: { kind: 'event', eventName: e.target.value } })} /></label>}
          <p className="text-xs text-ink-secondary sm:col-span-2">保存流程后可将此节点添加为下方的触发器入口。应用事件可由下方手动发送、参考资料保存、独立文档或待办完成触发；关闭应用或锁库后不运行。</p>
          <button type="button" className="work-command" disabled={!!toReview.length || dirty || !draft.revision || missingFiles.length > 0 || workflowHasLocalMcp(draft) || node.trigger?.kind === 'manual'} onClick={() => void addNodeSchedule(node)}>启用此节点触发器</button>
        </> : node.kind === 'condition' ? <>
          <label className="work-label">条件来源<select aria-label="条件来源" className="work-input" value={node.condition?.source || 'reference'} onChange={e => patchNode(node.id, { condition: { source: e.target.value as WorkflowConditionSource, operator: node.condition?.operator || 'contains', value: node.condition?.value || '' } })}><option value="reference">本次参考材料</option><option value="csv">本次 CSV</option><option value="previous">直接前置步骤结果</option></select></label>
          <label className="work-label">条件操作<select aria-label="条件操作" className="work-input" value={node.condition?.operator || 'contains'} onChange={e => patchNode(node.id, { condition: { source: node.condition?.source || 'reference', operator: e.target.value as WorkflowConditionOperator, value: node.condition?.value || '' } })}><option value="contains">包含</option><option value="not_contains">不包含</option><option value="equals">等于</option><option value="not_equals">不等于</option><option value="exists">有内容</option><option value="not_exists">为空</option><option value="gt">数字大于</option><option value="gte">数字大于等于</option><option value="lt">数字小于</option><option value="lte">数字小于等于</option></select></label>
          <label className="work-label sm:col-span-2">比较值<input aria-label="条件比较值" className="work-input" maxLength={1000} value={node.condition?.value || ''} disabled={node.condition?.operator === 'exists' || node.condition?.operator === 'not_exists'} onChange={e => patchNode(node.id, { condition: { source: node.condition?.source || 'reference', operator: node.condition?.operator || 'contains', value: e.target.value } })} /></label>
          <p className="text-sm text-ink-secondary sm:col-span-2">条件步骤只产生 true 或 false；从条件步骤连出的每条线必须选择对应分支。</p>
        </> : node.kind === 'render_chart' ? <>
          <label className="work-label">{node.chartType === 'scatter' ? 'X 轴数值列（从 1 开始）' : '分类列（从 1 开始）'}<input className="work-input" type="number" min={1} max={12} value={node.categoryColumn + 1} onChange={e => patchNode(node.id, { categoryColumn: Number(e.target.value) - 1 })} /></label>
          <label className="work-label">图表类型<select aria-label="图表类型" className="work-input" value={node.chartType} onChange={e => { const chartType = e.target.value as 'bar' | 'horizontal_bar' | 'line' | 'pie' | 'scatter'; patchNode(node.id, { chartType, ...(chartType === 'pie' ? { valueColumns: node.valueColumns.slice(0, 1) } : {}) }); }}><option value="bar">柱状图</option><option value="horizontal_bar">水平条形图</option><option value="line">折线图</option><option value="pie">饼图</option><option value="scatter">散点图</option></select></label>
          <fieldset className="sm:col-span-2"><legend className="mb-2 text-sm">数值列（{node.chartType === 'pie' ? '饼图选择 1 列' : '选择 1–6 列'}，从 1 开始）</legend><div className="flex flex-wrap gap-3">{Array.from({ length: 12 }, (_, i) => <label key={i} className="flex gap-1 text-sm"><input type="checkbox" checked={node.valueColumns.includes(i)} disabled={node.chartType === 'pie' && !node.valueColumns.includes(i)} onChange={e => patchNode(node.id, { valueColumns: e.target.checked ? [...node.valueColumns, i].sort((a, b) => a - b) : node.valueColumns.filter(v => v !== i) })} />{i + 1}</label>)}</div></fieldset>
          <label className="work-label">单位<input className="work-input" maxLength={20} value={node.unit} onChange={e => patchNode(node.id, { unit: e.target.value })} /></label>
        </> : node.kind === 'build_presentation' ? <div className="grid gap-2 text-sm sm:col-span-2">
          <p>可连入文档、图片、图表、整理 Markdown 或模型文稿。按下列顺序组稿，未命中的分支会跳过。可连接「导出文件」生成 PPTX。</p>
          {inputs.map((inputNode, index) => <div className="flex flex-wrap items-center gap-2" key={inputNode.id}>
            {index + 1} · {inputNode.title} · {NODE_LABELS[inputNode.kind]}
            <button className="work-command" disabled={!index} onClick={() => movePageSource(index, -1)}>上移</button>
            <button className="work-command" disabled={index === inputs.length - 1} onClick={() => movePageSource(index, 1)}>下移</button>
          </div>)}
        </div> : node.kind === 'export_file' ? <label className="work-label sm:col-span-2">交付文件格式
          <select className="work-input" value={node.exportFormat} onChange={event => patchNode(node.id, { exportFormat: event.target.value as WorkflowFileFormat })}>
            {(['pptx', 'docx', 'xlsx', 'xls', 'png', 'svg'] as const).map(format => <option key={format} value={format} disabled={inputs.length === 1 && !formats.includes(format)}>{format.toUpperCase()}</option>)}
          </select>
          <span className="text-xs text-ink-secondary">{formats.length ? '来源：' + inputs[0].title + ' · 可选 ' + formats.join('、').toUpperCase() : '请连接一份文稿、图片、图表、表格或演示。'} · 用步骤标题命名，在运行中心下载。</span>
        </label> : isFileNode(node) ? <p className="text-sm text-ink-secondary sm:col-span-2">在下方「本次运行输入」中选择文件。{node.kind === 'input_image' ? '连到模型生成文档或循环可分析图片，连到组装演示可插入原图，也可直接导出 PNG。' : node.kind === 'input_document' ? '提取正文后可连到文稿、演示、智能体或导出文件。' : '可连到检查 CSV、生成图表、模型生成文档或导出 XLSX。'}</p>
          : <p className="text-sm text-ink-secondary">检查本次 CSV 的表头与数据；不会执行单元格公式。</p>}
      </section>}
      <div className="grid gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
        <label className="work-label">前置步骤<select aria-label="前置步骤" className="work-input" value={from} onChange={e => { const value = e.target.value; setFrom(value); if (!draft.nodes.some(n => n.id === value && isBranchNode(n))) setEdgeWhen(''); }}><option value="">请选择</option>{draft.nodes.map((n, i) => <option key={n.id} value={n.id}>{i + 1}. {n.title}</option>)}</select></label>
        <label className="work-label">后续步骤<select aria-label="后续步骤" className="work-input" value={to} onChange={e => setTo(e.target.value)}><option value="">请选择</option>{draft.nodes.map((n, i) => <option key={n.id} value={n.id}>{i + 1}. {n.title}</option>)}</select></label>
        {draft.nodes.some(n => n.id === from && isBranchNode(n)) ? <label className="work-label">分支值<select aria-label="分支值" className="work-input" value={edgeWhen} onChange={e => setEdgeWhen(e.target.value as '' | 'true' | 'false')}><option value="">请选择</option><option value="true">true</option><option value="false">false</option></select></label> : <span />}
        <button className="work-command self-end" disabled={!from || !to || draft.nodes.some(n => n.id === from && isBranchNode(n)) && !edgeWhen} onClick={connect}>连接步骤</button>
      </div>
      {!!draft.edges.length && <ul className="space-y-2">{draft.edges.map(e => <li key={e.from + ':' + e.to + ':' + (e.when || '')} className="flex flex-wrap items-center gap-2 text-sm"><span>{draft.nodes.find(n => n.id === e.from)?.title} {e.when ? `(${e.when})` : ''} → {draft.nodes.find(n => n.id === e.to)?.title}</span><button className="work-command" onClick={() => change(pruneAgentStepBindings({ ...draft, edges: draft.edges.filter(edge => edge !== e) }))}>移除此连线</button></li>)}</ul>}
      <div className="flex flex-wrap items-center gap-3"><button className="work-command bg-brand text-white" onClick={() => void save()} disabled={!draft.nodes.length}>保存工作流</button><span className="text-sm text-ink-secondary">{draftPending ? '草稿字段暂时不完整，最后一个有效版本仍保留。' : store.workflowDraftSaving ? '正在加密保存本机草稿…' : store.storageError ? '本机草稿未确认保存，请检查存储后重试。' : dirty ? '修改已加密保存为本机草稿；点击“保存工作流”后才能运行。' : draft.revision ? `已保存修订 ${draft.revision}` : '尚未保存'} · 最多 12 个步骤 / 6 个模型步骤</span></div>
    </fieldset>
    <section aria-label="工作流运行输入" className="space-y-3 border-t border-line pt-4"><h2 className="font-semibold">本次运行输入</h2>
      <WorkflowInputs active={active} key={draft.id + ':' + inputSession} graph={draft} input={input} change={changeFile} />
      {draft.nodes.some(n => n.kind === 'trigger') && <label className="work-label">本次触发入口<select className="work-input" value={input.triggerNodeId ?? ''} onChange={e => { setInput({ ...input, triggerNodeId: e.target.value || undefined }); setConsent(false); }}><option value="">默认手动入口</option>{draft.nodes.filter(n => n.kind === 'trigger').map(n => <option key={n.id} value={n.id}>{n.title} · {n.trigger?.kind}</option>)}</select></label>}
      <label className="work-label">工作流参考材料<textarea aria-label="工作流参考材料" className="work-input min-h-24" maxLength={50000} value={input.reference} onChange={e => { setInput({ ...input, reference: e.target.value }); setConsent(false); }} /></label>
      <label className="work-label">工作流 CSV<textarea aria-label="工作流 CSV" className="work-input min-h-24 font-mono" maxLength={100000} value={input.csv} onChange={e => { inputGeneration.current++; setSheetNotice(''); setScheduleConsent({}); setInput({ ...input, csv: e.target.value }); setInputSheet(''); setInputError(''); setConsent(false); }} placeholder={'月份,销量\n一月,12\n二月,18'} /></label>
      <div className="flex flex-wrap items-center gap-2"><button type="button" className="work-command" onClick={() => inputFile.current?.click()}><FileUp size={16} />导入 CSV / XLSX</button><input ref={inputFile} hidden type="file" accept=".csv,.xlsx" aria-label="选择工作流 CSV 或 XLSX 文件" onChange={e => { void importInputFile(e.target.files?.[0]); e.target.value = ''; }} />{workbook.controls(importInputFile, busy)}{sheetNotice && <span className="text-xs text-ink-secondary">{sheetNotice}</span>}{inputSheet && <span role="status" className="text-sm text-ink-secondary">工作表：{inputSheet}</span>}{inputError && <span role="alert" className="text-sm text-danger">{inputError}</span>}</div>
      <p className="text-xs text-ink-secondary">公共参考材料和 CSV 与上方文件分开使用。表格最多 2,000 条、12 列和 10 万字符，单张图最多 50 条。运行快照在本机加密保存。</p>
      {usesModel && <label className="work-label">工作流默认模型<select aria-label="工作流默认模型" className="work-input" value={chosen} onChange={e => { setProfileId(e.target.value); setConsent(false); }}><option value="">选择模型</option>{store.profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}{accountOption}</select></label>}
      {draft.nodes.flatMap(node => [...(node.agent?.capabilities ?? []), ...(node.capability ? [node.capability] : [])]).filter(resource => resource.kind === 'mcp').map((resource,index) => <span key={resource.id+index} className="inline-flex items-center"><Hint label={'MCP 工具 ' + resource.name}>{hasLocalMcp(resource) ? `本机 stdio · ${resource.localPackage?.name}@${resource.localPackage?.version} · 工具 ${resource.toolName}。运行时按任务启动，并以本机用户权限执行。` : `远程 HTTPS · ${resource.endpoint} · 工具 ${resource.toolName}。执行会发送映射输入并可能产生外部操作。`}</Hint></span>)}
      <WorkflowPreview graph={draft} input={input} routes={routes} missingFiles={missingFiles} />
      {workflowHasLocalMcp(draft) && <p className="text-sm text-ink-secondary">此工作流包含本机 MCP，需要桌面端及已安装的工具，仅可手动运行。</p>}
      {cloud && <label className="flex items-start gap-2 text-sm"><input className="mt-1" type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />允许本次按已保存工作流向所选云端模型发送节点要求、所选输入与前置结果，并允许绑定 MCP 按映射输入执行（最多 {maxWorkflowModelRequests(draft.nodes)} 次模型请求，可能计费）</label>}
      {toReview.length > 0 && <div className="flex flex-wrap items-center gap-2 text-xs text-ink-secondary">
        <span>运行前需审阅代码：</span>{toReview.map(step => <button key={step.id} type="button" className="work-command"
          onClick={() => { setSelected(step.id); taskNavigation.showInput(); }}>审阅 · {step.title}</button>)}
      </div>}
      <button className="work-command bg-brand text-white" disabled={busy || workbook.pending || !!transfer || !!toReview.length || dirty || !draft.revision || Boolean(store.storageError) || missingFiles.length > 0 || routes.some(route => !route.destination) || Boolean(cloud && !consent) || runs.some(r => r.status === 'running' && r.workflow?.definition.id === draft.id)} onClick={() => void start()}>手动运行工作流</button>
    </section>
    <section aria-label="工作流触发器" className="space-y-3 border-t border-line pt-4"><h2 className="font-semibold">触发器</h2>
      <div><Hint label="触发器说明">触发器只在应用开启且密钥库解锁时运行。包括 reference.added、task.completed 和 todo.completed。关闭客户端期间不会后台执行，错过的工作不会自动重放。云端步骤需要本次授权；含本机 MCP 的工作流不能使用触发器。</Hint></div>
      {scheduleKind === 'event' && <div className="flex flex-wrap items-end gap-3 text-sm"><label className="work-label">事件内容
        <select className="work-input" value={eventInput} onChange={e => setEventInput(e.target.value as typeof eventInput)}><option value="fixed">仅触发，沿用固定输入</option><option value="reference">将成果 / 资料正文 / 待办标题填入参考材料</option><option value="csv">将事件内容作为 CSV</option></select></label>
        <label><input type="checkbox" checked={coalesce} onChange={e => setCoalesce(e.target.checked)} /> 待处理事件只保留最新一条</label></div>}
      <div className="grid gap-3 sm:grid-cols-[auto_1fr_auto]"><select aria-label="触发器类型" disabled={workflowHasLocalMcp(draft)} className="work-input" value={scheduleKind} onChange={e => setScheduleKind(e.target.value as WorkflowScheduleKind)}><option value="interval">定时</option><option value="event">事件</option></select>
        {scheduleKind === 'interval' ? <label className="work-label">间隔（分钟）<input aria-label="触发间隔分钟" className="work-input" type="number" min={5} max={43200} value={scheduleMinutes} onChange={e => setScheduleMinutes(e.target.value)} /></label> : <label className="work-label">事件名称<input aria-label="触发事件名称" className="work-input" maxLength={100} value={scheduleEvent} onChange={e => setScheduleEvent(e.target.value)} /></label>}
        <button className="work-command self-end" disabled={!!toReview.length || !!transfer || dirty || !draft.revision || busy || missingFiles.length > 0 || workflowHasLocalMcp(draft)} onClick={() => void addSchedule()}>添加触发器</button></div>
      {scheduleKind === 'event' && <button type="button" className="work-command" onClick={() => void store.triggerWorkflowEvent(scheduleEvent).then(() => setNotice('事件已发送；远程步骤等待本次授权。')).catch(e => setError(e instanceof Error ? e.message : '事件发送失败'))}>发送此应用事件</button>}
      <ul className="space-y-2">{(store.workflowSchedules ?? []).filter(item => item.workflowId === draft.id).map(item => {
        const itemCloud = (store.workflows.find(workflow => workflow.id === item.workflowId && workflow.revision === item.workflowRevision)?.nodes ?? []).some(node => {
          if (node.agent?.capabilities?.some(resource => resource.kind === 'mcp')) return true;
          if (!isWorkflowModelNode(node)) return false;
          const routeId = node.profileId || item.profileId;
          return routeId === ACCOUNT_MODEL_ID || ['relay', 'direct'].includes(store.profiles.find(profile => profile.id === routeId)?.mode || '');
        });
        const needsManual = item.enabled && ['awaiting-device','awaiting-authorization','error'].includes(item.status);
        const head = item.pendingEvents?.[0];
        const consentId = JSON.stringify([item.id, item.workflowRevision, head?.id, item.profileId, item.nextRunAt]);
        const sourceName = head && (item.eventName === 'task.completed' ? store.artifacts.find(a => a.id === head.artifactId)?.name
          : item.eventName === 'reference.added' ? store.referenceDocuments.find(a => a.id === head.sourceId && matchesReference(a, head.artifactId))?.name
          : item.eventName === 'todo.completed' ? store.personalItems.find(a => a.id === head.sourceId)?.title : undefined);
        return <li key={item.id} className="flex flex-wrap items-center gap-2 rounded border border-line p-3 text-sm"><span>{item.kind === 'interval' ? `每 ${item.intervalMinutes} 分钟` : `事件：${item.eventName}`} · 修订 {item.workflowRevision} · {scheduleStatuses[item.status]}{item.nextRunAt ? ` · 下次 ${new Date(item.nextRunAt).toLocaleString()}` : ''}</span>
          {!!item.input.files?.length && <span className="break-all text-xs text-ink-secondary">固定附件 · {item.input.files.map(fileName).join('、')}</span>}
          {item.pendingEvents?.length ? <span>待处理 {item.pendingEvents.length} 条 · {item.eventInput === 'reference' ? '发送事件正文' : item.eventInput === 'csv' ? '发送事件 CSV' : '固定输入'} · {new Date(item.pendingEvents[0].createdAt).toLocaleString()}</span> : null}
          {item.lastError && <span className="text-xs text-ink-secondary">{item.lastError}</span>}
          {needsManual && head && <><span className="truncate">{sourceName || (head.sourceId === 'manual' ? '手动事件' : '来源不可用')}</span>
            <button className="work-command" onClick={() => void store.skipWorkflowEvent(item.id, head.id).catch(e => setError(e.message))}>跳过本条</button></>}
          {itemCloud && needsManual && <label className="flex items-center gap-1"><input type="checkbox" checked={Boolean(scheduleConsent[consentId])} onChange={e => setScheduleConsent({ ...scheduleConsent, [consentId]: e.target.checked })} />本次云端模型/MCP执行授权</label>}
          {needsManual && <button className="work-command" disabled={itemCloud && !scheduleConsent[consentId]} onClick={() => { const allowed=Boolean(scheduleConsent[consentId]); setScheduleConsent(current => ({...current,[consentId]:false})); void store.runWorkflowSchedule(item.id, allowed, head?.id).then(() => setNotice('已按当前触发器创建运行记录。')).catch(e => setError(e instanceof Error ? e.message : '无法执行触发器。')); }}>现在运行</button>}
          {item.status === 'paused' && <button className="work-command" disabled={busy || dirty || missingFiles.length > 0 || workflowHasLocalMcp(draft) || routes.some(route => !route.destination)} onClick={() => void updatePausedSchedule(item)}>用当前修订和输入更新</button>}
          {item.status === 'enabled' || (item.status === 'paused' && item.workflowRevision === draft.revision) ? <button className="work-command" disabled={busy} onClick={() => void store.toggleWorkflowSchedule(item.id, item.status === 'paused').catch(e => setError(e instanceof Error ? e.message : '无法修改触发器。'))}>{item.status === 'enabled' ? '暂停' : '恢复'}</button> : null}
          <button className="work-command" onClick={() => void store.removeWorkflowSchedule(item.id).catch(e => setError(e instanceof Error ? e.message : '无法删除触发器。'))}>删除</button></li>;
      })}</ul>
    </section>
      </div>
  </div></section>;
}
