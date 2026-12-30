import { useEffect, useMemo, useState } from 'react';
import { listCapabilities, resolveCapabilities, type SharedCapability } from '@/api/capabilities';
import { firstPage, pageSize } from '@/api/library';
import { NODE_LABELS, isWorkflowModelNode, type WorkflowDefinition } from '@/workflows/definition';
import { isFileNode } from '@/workflows/inputFiles';
import { exportWorkflowDefinition, WORKFLOW_VERSION } from '@/workflows/portable';
import { replaceDependency, replacementIssue, reviewRequired, sharedIds, workflowCompatibility, type Dependency } from '@/workflows/sharing';
import { LibrarySearch } from './LibrarySearch';
import { hasLocalMcp } from '@/agents/capabilities';

export interface TransferRequest {
  purpose: 'publish' | 'organization' | 'file' | 'repair';
  definition: WorkflowDefinition;
  version: number;
  organizationId: number | null;
  organizationName?: string;
  templateName?: string;
  templateId?: string;
  userId?: number;
}

function ReplacementPicker({ source, graph, request, onPick, onClose }: {
  source: Dependency; graph: WorkflowDefinition; request: TransferRequest;
  onPick: (item: SharedCapability) => void; onClose: () => void;
}) {
  const { organizationId, organizationName } = request;
  const [page, setPage] = useState({ ...firstPage, scope: organizationId ? String(organizationId) : '' });
  const [items, setItems] = useState<SharedCapability[]>([]);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setItems([]); setError(''); setPending(true);
    void listCapabilities(page).then(result => {
      if (live) setItems(result);
    }).catch(() => {
      if (live) setError('无法读取能力仓库，请核对登录状态后重试。');
    }).finally(() => { if (live) setPending(false); });
    return () => { live = false; };
  }, [page]);
  const choices = items.slice(0, pageSize).filter(item => item.status === 'published' && item.resource.kind === source.resource.kind
    && (!organizationId || item.organizationId === null || item.organizationId === organizationId));
  return <div className="mt-2 grid min-w-0 gap-2 rounded-lg border border-line bg-surface p-3" aria-label="替换共享能力">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>为“{source.resource.name}”选择已审批版本</strong>
      <button type="button" onClick={onClose} className="work-command">取消选择</button>
    </div>
    <LibrarySearch page={page} count={items.length} disabled={pending}
      organizations={organizationId ? [{ id: organizationId, name: organizationName || '目标组织' }] : []}
      onLoad={setPage} />
    {pending ? <p>读取中…</p> : error ? <p role="alert">{error}</p> : !choices.length &&
      <p className="text-ink-secondary">本页没有符合范围的同类能力。可搜索、翻页或切换至全站共享。</p>}
    {choices.map(item => {
      const issue = replacementIssue(graph, source, item, organizationId);
      const resource = item.resource;
      return <div key={item.id} className="min-w-0 border-t border-line pt-2">
        <p className="break-all">{resource.name} · v{resource.version} · {item.organizationId === null ? '全站共享' : '组织 #' + item.organizationId}</p>
        {resource.description && <p className="break-words text-ink-secondary">{resource.description}</p>}
        <details className="my-2"><summary>查看内容与字段</summary>
          <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{resource.kind === 'skill'
            ? resource.content : resource.fn ? JSON.stringify(resource.fn, null, 2)
            : JSON.stringify({ endpoint: resource.endpoint, tool: resource.toolName, inputs: resource.inputFields, outputs: resource.outputFields }, null, 2)}</pre>
        </details>
        {issue ? <p className="text-danger">{issue}</p> :
          <button className="work-command" type="button" onClick={() => onPick(item)}>替换此处 · {resource.name} v{resource.version}</button>}
      </div>;
    })}
  </div>;
}

export function WorkflowTransferPanel({ request, onAccept, onCancel, busy }: {
  request: TransferRequest; onAccept: (definition: WorkflowDefinition) => void; onCancel: () => void; busy: boolean;
}) {
  const { purpose, organizationId, organizationName, version, userId } = request;
  const sharing = purpose === 'publish';
  const repairing = purpose === 'repair';
  const [copy, setCopy] = useState(request.definition);
  const [picker, setPicker] = useState<Dependency>();
  const [attempt, setAttempt] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [result, setResult] = useState<{ graph: WorkflowDefinition; attempt: number; items: SharedCapability[]; error?: string }>();
  const ids = useMemo(() => sharedIds(copy), [copy]);
  const check = request.purpose !== 'file' || attempt > 0;
  const checked = result?.graph === copy && result.attempt === attempt ? result : null;
  const pending = Boolean(check && userId && ids.length && !checked);
  useEffect(() => {
    if (!check || !userId || !ids.length) return;
    const controller = new AbortController();
    void resolveCapabilities(ids, controller.signal).then(items => {
      if (!controller.signal.aborted) setResult({ graph: copy, attempt, items });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ graph: copy, attempt, items: [], error: '无法核对共享能力，请检查连接、账号和服务端版本后重试。' });
    });
    return () => controller.abort();
  }, [attempt, copy, ids, check, userId]);
  const report = workflowCompatibility(copy, checked && !checked.error ? checked.items : null, organizationId, sharing);
  const unresolved = report.flatMap(row => row.resources).filter(dep => dep.issue).length;
  const different = copy !== request.definition;
  let exportError = '';
  if (sharing && !unresolved) {
    try { exportWorkflowDefinition(copy); }
    catch (reason) { exportError = reason instanceof Error ? reason.message : '请检查流程定义。'; }
  }
  function replace(item: SharedCapability) {
    if (!picker) return;
    try {
      setCopy(replaceDependency(copy, picker, item, organizationId));
      setFeedback('已在本次副本中替换“' + picker.resource.name + '”为“' + item.resource.name + '”。');
      setPicker(undefined);
    } catch (reason) {
      setFeedback(reason instanceof Error ? reason.message : '替换失败，请检查输入输出。');
    }
  }
  const target = sharing ? '发布至 ' + organizationName : repairing ? '检查当前工作流' : '从' + (organizationName || '本机文件') + '载入';
  return <fieldset disabled={busy} aria-label="工作流兼容检查" className="min-w-0 space-y-3 rounded-xl border border-line bg-muted p-4 text-sm text-ink">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="break-all">{target} · {copy.name}</strong>
      <button type="button" className="work-command" onClick={onCancel}>取消检查</button>
    </div>
    <p>格式 v{version}{version !== WORKFLOW_VERSION && ' → v' + WORKFLOW_VERSION + '（兼容读取）'} · {copy.nodes.length} 个步骤 · {copy.edges.length} 条连线 ·
      {pending ? ' 正在核对依赖…' : unresolved ? ' ' + unresolved + ' 处依赖待处理' : ' 依赖检查通过'}</p>
    <p className="text-xs text-ink-secondary">{sharing
      ? '只修改本次共享副本。包含步骤内容、固定输入、智能体指令与工具代码，不含本机模型连接、运行材料与审阅授权。'
      : repairing ? '替换仅应用到当前草稿，不改变仓库或历史记录。请检查工具代码并保存工作流。'
        : '将创建一份新草稿。模型连接、文件、函数审阅和触发器启用状态需在本机重新确认。'}</p>
    {!!ids.length && <div className="flex flex-wrap items-center gap-2">
      {userId ? <button type="button" className="work-command" disabled={pending}
        onClick={() => setAttempt(n => n + 1)}>{check ? '重新核对依赖' : '用当前账号核对依赖'}</button> : <span>请登录后核对共享版本。</span>}
      <span className="text-xs text-ink-secondary">核对仅向账号服务发送 {ids.length} 个共享能力编号。</span>
    </div>}
    {checked?.error && <p role="alert" className="text-danger">{checked.error}</p>}
    {exportError && <p role="alert" className="text-danger">{exportError}</p>}
    <ol className="max-h-[54vh] space-y-2 overflow-auto" aria-label="逐步骤兼容报告">
      {report.map(({ node, resources }, index) => <li key={node.id} className="min-w-0 rounded-lg border border-line bg-surface p-3">
        <p className="break-words font-medium">{index + 1}. {node.title} · {NODE_LABELS[node.kind]}</p>
        <p className="mt-1 text-xs text-ink-secondary">{isWorkflowModelNode(node) ? '在接收端选择模型。' : isFileNode(node) ? '在接收端选择文件。'
          : node.kind === 'trigger' ? '需手动启用触发器。' : node.kind === 'function' ? '运行前需审阅函数。' : '步骤兼容。'}
          {node.agent && ' 智能体使用指令和字段快照。'}
          {reviewRequired(node) && !sharing && ' 此步骤有代码待审阅。'}</p>
        {resources.map(dep => <div key={dep.slot} className="mt-2 min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="break-all">{dep.resource.name} · v{dep.resource.version}</span>
            {userId && <button type="button" className="work-command" onClick={() => setPicker(dep)}>选择替代能力</button>}
          </div>
          {dep.issue
            ? <p className="text-xs text-danger">{pending && dep.resource.sharedId ? '核对中…' : dep.issue}</p>
            : <span className="text-xs text-ink-secondary">{dep.resource.sharedId ? '已核对内容与版本' : hasLocalMcp(dep.resource) ? '本机 MCP · 仅桌面版手动运行' : '随定义保存的快照'}</span>}
          {picker?.nodeId === node.id && picker.slot === dep.slot && <ReplacementPicker
            source={picker} graph={copy} request={request} onPick={replace} onClose={() => setPicker(undefined)} />}
        </div>)}
      </li>)}
    </ol>
    {feedback && <p role="status">{feedback}</p>}
    {request.templateId && sharing && <p>将更新已有模板“{request.templateName}”。</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className="work-command bg-brand text-white"
        disabled={!!picker || pending || (repairing && !different) || Boolean(sharing && (unresolved || exportError))}
        onClick={() => onAccept(copy)}>{sharing ? request.templateId ? '确认更新组织模板' : '确认发布到组织'
          : repairing ? '应用替换到当前草稿' : unresolved ? '载入待修复草稿' : '载入为新草稿'}</button>
      {different && <button type="button" className="work-command"
        onClick={() => { setCopy(request.definition); setPicker(undefined); setFeedback(''); }}>撤销本次全部替换</button>}
    </div>
  </fieldset>;
}
