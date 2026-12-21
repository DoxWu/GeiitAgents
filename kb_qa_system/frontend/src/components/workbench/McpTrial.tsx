import { useEffect, useRef, useState } from 'react';
import { callMcp, verifyCapability } from '@/api/capabilities';
import { validateCapability, type CapabilityResource } from '@/agents/capabilities';
import { agentMessages, validateAgentOutput } from '@/agents/definition';
import { ensureLocalMcpConnected, disconnectLocalMcpSession } from '@/services/localMcp';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { sourceCsv } from '@/workflows/tablePort';

export function McpTrial({ resource }: { resource: CapabilityResource }) {
  const [fields, setFields] = useState<Record<string,string>>({});
  const [consent, setConsent] = useState(false), [busy, setBusy] = useState(false);
  const [result, setResult] = useState(''), [notice, setNotice] = useState('');
  const [path, setPath] = useState('result');
  const pending = useRef<AbortController>();
  const capture = useWorkbenchFence();
  useEffect(() => {
    setFields({}); setConsent(false); setResult(''); setNotice(''); setBusy(false);
    return () => { pending.current?.abort(); pending.current = undefined; };
  }, [resource]);
  const local = resource.transport === 'stdio';
  async function run() {
    if (!consent || pending.current) return;
    const current = capture(), controller = new AbortController(), session = crypto.randomUUID();
    const {signal} = controller;
    pending.current = controller; setConsent(false); setBusy(true); setNotice(''); setResult('');
    let started = false;
    try {
      const saved = validateCapability(resource);
      if (saved.kind !== 'mcp' || !local && !saved.sharedId) throw new Error('请先导入审核通过的 MCP 连接。');
      const contract = { id:saved.id, name:saved.name, summary:saved.description, instructions:'试运行', inputFields:saved.inputFields!, outputFields:saved.outputFields! };
      const values: Record<string,string|number|boolean> = {};
      for (const field of contract.inputFields) {
        const value = fields[field.key] ?? '';
        if (!value.trim()) { if (field.required) throw new Error('请填写' + field.label); continue; }
        values[field.key] = field.type === 'boolean' ? value === 'true' : field.type === 'number' ? Number(value) : value;
      }
      if (saved.localInputMode === 'json') {
        let args;
        try { args = JSON.parse(String(values.arguments ?? '{}')); } catch { throw new Error('请检查 JSON 输入参数。'); }
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('输入参数必须为 JSON 对象。');
      }
      agentMessages(contract, values);
      await verifyCapability(saved, signal);
      if (local) await ensureLocalMcpConnected([saved], session, signal);
      if (!current() || signal.aborted) return;
      started = true;
      const output = await callMcp(saved, values, signal, session);
      await verifyCapability(saved, signal);
      if (current() && !signal.aborted) setResult(JSON.stringify(validateAgentOutput(output, contract), null, 2));
    } catch (e) {
      if (current() && pending.current === controller) setNotice((started ? '工具可能已执行，请先核对操作结果。' : '') + (signal.aborted ? '已停止等待。' : e instanceof Error ? e.message : '试运行失败。'));
    } finally {
      if (local) await disconnectLocalMcpSession(session).catch(() => {});
      if (current() && pending.current === controller) { pending.current = undefined; setBusy(false); }
    }
  }
  async function saveTable() {
    const current = capture();
    try {
      const csv = sourceCsv(result, path.trim(), true);
      const store = useWorkbenchStore.getState(), id = crypto.randomUUID(), title = resource.name.slice(0,80);
      store.updateProject(id, {id, kind:'chart', title, images:[], updatedAt:new Date().toISOString(),
        content:JSON.stringify({title, csv, categoryColumn:0, valueColumn:1, valueColumns:[1], chartType:'bar', unit:''})});
      await store.retryStorage();
      if (current()) setNotice('已保存到图表工具的本机草稿，请核对明细和绘图列。');
    } catch (e) { if (current()) setNotice(e instanceof Error ? e.message : '保存失败。'); }
  }
  function change(key: string, value: string) {
    setFields(prev => ({ ...prev, [key]:value })); setConsent(false); setResult(''); setNotice('');
  }
  return <details className="min-w-0 rounded border border-line p-3"><summary className="cursor-pointer text-sm">试运行已保存的工具 · {resource.toolName}</summary>
    <fieldset disabled={busy} className="mt-3 grid gap-2 text-sm">
      {resource.inputFields?.map(f => <label className="work-label" key={f.key}>{f.label}{f.required ? ' *' : ''}
        {f.type === 'boolean' ? <select className="work-input" value={fields[f.key] ?? ''} onChange={e => change(f.key, e.target.value)}>
          <option value="">未填写</option><option value="true">是</option><option value="false">否</option></select>
          : f.type === 'number' ? <input className="work-input" type="number" step="any" value={fields[f.key] ?? ''} onChange={e => change(f.key,e.target.value)} />
          : <textarea maxLength={50000} className="work-input" value={fields[f.key] ?? ''} placeholder={f.description} onChange={e => change(f.key,e.target.value)} />}
      </label>)}
      <label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} /> 允许本次将以上参数发送给 {local ? '本机 ' + resource.localPackage?.name : resource.endpoint} 的 {resource.toolName}。这会实际调用工具，可能产生写入。</label>
      <button type="button" className="work-command justify-self-start" disabled={!consent} onClick={() => void run()}>运行一次</button>
    </fieldset>
    {busy && <button type="button" className="work-command" onClick={() => pending.current?.abort()}>停止等待</button>}
    {result && <div className="grid gap-2 pt-2"><pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-xs">{result}</pre>
      <label className="work-label">明细路径<input className="work-input" value={path} placeholder="例如 result.rows" onChange={e => setPath(e.target.value)} /></label>
      <button type="button" className="work-command justify-self-start" onClick={() => void saveTable()}>将明细存为图表草稿</button>
    </div>}
    {notice && <p role="status" className="mt-2 text-sm">{notice}</p>}
  </details>;
}
