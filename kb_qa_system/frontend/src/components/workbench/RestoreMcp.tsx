import { useEffect, useRef, useState } from 'react';
import type { CapabilityResource } from '@/agents/capabilities';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { matchesPackage } from '@/services/restoreBindings';
import { cancelLocalMcp, installLocalMcpPackage, isLocalMcpDesktop, listLocalMcpPackages, type LocalMcpPackage } from '@/services/localMcp';

export function RestoreMcp({ group, onSaved }: { group: CapabilityResource[]; onSaved: (name: string) => void }) {
  const item = group[0], pkg = item.localPackage!, label = pkg.name + '@' + pkg.version;
  const [options, setOptions] = useState<LocalMcpPackage[]>();
  const [selected, setSelected] = useState(''), [args, setArgs] = useState(''), [env, setEnv] = useState('{}');
  const [busy, setBusy] = useState(''), [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => { active.current?.abort(); }, []);
  async function run(kind: '绑定' | '安装' | '检查') {
    if (active.current) return;
    const controller = new AbortController(), { signal } = controller;
    active.current = controller;
    setBusy(kind); setError('');
    try {
      if (kind === '绑定') {
        let variables: Record<string, string>;
        try { variables = JSON.parse(env); } catch { throw new Error('请填写有效的 JSON 环境变量对象。'); }
        if (!variables || Array.isArray(variables) || typeof variables !== 'object') throw new Error('环境变量必须是 JSON 对象。');
        if (!window.confirm('将以当前 Windows 用户权限启动 ' + label + '，读取工具定义并检查结构。不会调用工具。确认将本次参数用于列出的工具与引用，必要时在私有仓库补回历史工具？')) return;
        await useWorkbenchStore.getState().rebindLocalMcp(item, { installationId: selected,
          args: args.split(/\r?\n/).filter(Boolean), env: variables }, signal);
        if (useWorkbenchStore.getState().unlocked) onSaved(label);
        return;
      }
      let installed: LocalMcpPackage | undefined;
      if (kind === '安装') {
        const registry = pkg.ecosystem === 'npm' ? 'https://registry.npmjs.org' : 'https://pypi.org/simple';
        if (!window.confirm('从 ' + registry + ' 下载并安装 ' + label + ' 及依赖？请确认信任该包。安装后仍需手动连接。')) return;
        const requestId = crypto.randomUUID();
        signal.addEventListener('abort', () => { void cancelLocalMcp(requestId).catch(() => {}); }, { once: true });
        installed = await installLocalMcpPackage(pkg.ecosystem, pkg.name, pkg.version, registry, requestId);
      }
      signal.throwIfAborted();
      const list = (await listLocalMcpPackages()).filter(candidate => matchesPackage(item, candidate));
      signal.throwIfAborted();
      setOptions(list);
      setSelected(list.find(p => p.id === installed?.id)?.id ?? (list.length === 1 ? list[0].id : ''));
    } catch (e) {
      if (!signal.aborted) setError(e instanceof Error ? e.message : '重新绑定失败。');
    } finally { active.current = null; setBusy(''); }
  }
  return <fieldset disabled={!!busy} className="grid min-w-0 gap-2 border-t border-line py-3 text-sm">
    <p className="break-all">{pkg.ecosystem} · {label} · {item.localEntryPoint}</p>
    <p className="break-all text-xs text-ink-secondary">{group.map(t => t.toolName).join('、')}</p>
    {!isLocalMcpDesktop() ? <p>请在 Windows 桌面版完成本机绑定。</p> : <>
      <button className="work-command justify-self-start" onClick={() => void run('检查')}>检查本机安装</button>
      {options && (!options.length ? <button className="work-command justify-self-start" onClick={() => void run('安装')}>安装原版本</button> : <>
        <label className="work-label">匹配的本机安装<select className="work-input" value={selected} onChange={e => setSelected(e.target.value)}>
          <option value="">选择安装</option>{options.map(p => <option key={p.id} value={p.id}>{label} · {p.id.slice(0, 8)}</option>)}
        </select></label>
        {(!!item.localArgs?.length || !!Object.keys(item.localEnv ?? {}).length) && <button className="work-command justify-self-start" onClick={() => {
          setArgs(item.localArgs?.join('\n') ?? ''); setEnv(JSON.stringify(item.localEnv ?? {}));
        }}>显示并载入备份中的参数与环境变量</button>}
        <label className="work-label">启动参数（每行一项）<textarea className="work-input" value={args} onChange={e => setArgs(e.target.value)} /></label>
        <label className="work-label">环境变量 JSON<textarea className="work-input" value={env} onChange={e => setEnv(e.target.value)} /></label>
        <button disabled={!selected} className="work-command justify-self-start" onClick={() => void run('绑定')}>检查工具结构并加密绑定</button>
      </>)}
    </>}
    {busy && <p role="status">正在{busy}…</p>}{error && <p role="alert" className="break-words text-danger">{error}</p>}
  </fieldset>;
}
