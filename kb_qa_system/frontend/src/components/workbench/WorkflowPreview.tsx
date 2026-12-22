import { useMemo } from 'react';
import { workflowHasLocalMcp } from '@/agents/capabilities';
import { MAX_IMAGES_PER_MESSAGE } from '@/services/workbenchImages';
import { executionPlan } from '@/workflows/executionPlan';
import { isWorkflowModelNode, maxWorkflowModelRequests, type WorkflowDefinition, type WorkflowInput, type WorkflowNode } from '@/workflows/definition';
import { fileName } from '@/workflows/inputFiles';
import { Hint } from './Hint';

type Route = { nodeId: string; vision: boolean; destination?: string; profile?: { mode: 'local' | 'direct' | 'relay' } };
export function WorkflowPreview({ graph, input, routes, missingFiles }: {
  graph: WorkflowDefinition; input: WorkflowInput; routes: Route[]; missingFiles: WorkflowNode[];
}) {
  const plan = useMemo(() => {
    try { return executionPlan(graph, input.triggerNodeId); } catch { return null; }
  }, [graph, input.triggerNodeId]);
  if (!graph.nodes.length) return null;
  if (!plan) return <p className="text-sm text-danger">请检查步骤数量和连线后再预览。</p>;
  const limit = maxWorkflowModelRequests(graph.nodes);
  const models = plan.rows.filter(row => isWorkflowModelNode(row.node));
  const overBudget = models.filter((_, index) => index >= 6 || maxWorkflowModelRequests(models.slice(0, index + 1).map(row => row.node)) > 30);
  const needsDevice = routes.some(route => route.profile?.mode === 'local');
  const range = plan.minimum === plan.maximum ? String(plan.maximum) : plan.minimum + '–' + plan.maximum;
  return <section aria-label="运行前预览" className="min-w-0 space-y-2 rounded border border-line p-3 text-sm">
    <div className="flex flex-wrap items-center gap-2"><h3 className="font-medium">运行前预览</h3>
      <span>{plan.rows.filter(row => row.visits).length} 个可达步骤 · 预计 {range} 次模型请求</span>
      <Hint label="请求估算说明">按所选入口和可能的判断结果估算，包含循环与智能体调用工具后的追加请求。实际次数受提前停止、失败等影响。仅直连图片的模型接收图片副本，后续步骤可以收到上游结果。执行时请保持应用开启并解锁。</Hint>
    </div>
    <p className="text-xs text-ink-secondary">运行期间保持工作台开启并解锁{needsDevice ? '，并启动本机模型服务' : ''}。</p>
    {missingFiles.length > 0 && <p className="break-all text-danger">待选择文件：{missingFiles.map(node => node.title).join('、')}</p>}
    {(routes.length > 6 || limit > 30) && <p className="text-danger">全流程限 6 个模型步骤、30 次模型请求，请减少步骤或循环次数。</p>}
    <ol className="space-y-1">{plan.rows.map(({ node, incoming, visits, requests }, index) => {
      const route = routes.find(item => item.nodeId === node.id);
      const files = incoming.flatMap(edge => input.files?.filter(f => f.nodeId === edge.from) ?? []);
      const pictures = incoming.filter(edge => graph.nodes.some(item => item.id === edge.from && item.kind === 'input_image')).length;
      const textLength = files.reduce((sum, file) => file.kind === 'input_image' ? sum : sum + file.content.length,
        node.includeInputs ? input.reference.length + input.csv.length : 0);
      return <li key={node.id} className={'flex flex-wrap items-baseline gap-x-2 break-all ' + (visits ? '' : 'text-ink-secondary')}>
        <span>{index + 1}. {node.title}{!visits ? ' · 不执行' : visits < plan.paths ? ' · 按条件执行' : ''}</span>
        {route && <span className={route.destination ? 'text-xs text-ink-secondary' : 'text-xs text-danger'}>
          {route.destination ?? (route.vision ? '请选择支持图片的模型' : '请选择模型')}{route.vision ? ' · 图片副本' : ''}
          {!!visits && isWorkflowModelNode(node) && ' · ' + (requests > 1 ? '1–' : '') + requests + ' 次'}
        </span>}
        {!!visits && files.length > 0 && <span className="text-xs text-ink-secondary">连入：{files.map(fileName).join('、')}</span>}
        {workflowHasLocalMcp({ nodes: [node] }) && <span className="text-xs">需要桌面端及本机 MCP</span>}
        {overBudget.some(row => row.node.id === node.id) && <span className="text-xs text-danger">超出流程模型预算</span>}
        {route && pictures > MAX_IMAGES_PER_MESSAGE && <span className="text-xs text-danger">请拆分为每步最多 {MAX_IMAGES_PER_MESSAGE} 张图片</span>}
        {(node.kind === 'generate_document' || node.kind === 'loop') && textLength >= 100000 && <span className="text-xs text-danger">已选文本超过步骤容量，请拆分输入</span>}
      </li>;
    })}</ol>
  </section>;
}
