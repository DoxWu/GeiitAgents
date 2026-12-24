import { useMemo, useState } from 'react';
import { bindingGroups } from '@/services/restoreBindings';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { FileRestoreTarget } from './FileOrganizer';
import { RestoreMcp } from './RestoreMcp';

export type RestoreTarget = FileRestoreTarget | { kind: 'model'; id: string };

export function RestoreChecklist({ open }: { open: (target: RestoreTarget) => void }) {
  const { profiles = [], agents, workflows, workflowDraft, capabilities, organizerRuns = [], taskRuns = [],
    fileEditDraft, fileEditVersions = [], workflowSchedules = [] } = useWorkbenchStore();
  const [notice, setNotice] = useState('');
  const groups = useMemo(() => bindingGroups({ agents, workflows, workflowDraft, capabilities, taskRuns }),
    [agents, workflows, workflowDraft, capabilities, taskRuns]);
  const missing = profiles.filter(p => p.mode !== 'local' && !p.hasKey);
  const files: { target: FileRestoreTarget; label: string }[] = [
    ...(fileEditDraft ? [{ target: { kind: 'draft' as const, id: fileEditDraft.id }, label: '草稿 · ' + fileEditDraft.directoryName + ' / ' + fileEditDraft.name }] : []),
    ...fileEditVersions.map(r => ({ target: { kind: 'edit' as const, id: r.id }, label: '版本 · ' + r.directoryName + ' / ' + r.name + ' · ' + new Date(r.createdAt).toLocaleString() })),
    ...organizerRuns.filter(r => r.status !== 'undone').map(r => ({ target: { kind: 'organize' as const, id: r.id },
      label: '整理 · ' + r.directoryName + (r.destinationName ? ' → ' + r.destinationName : '') + ' · ' + new Date(r.createdAt).toLocaleString() })),
  ];
  const paused = workflowSchedules.filter(s => !s.enabled);
  if (!profiles.length && !groups.length && !files.length && !paused.length && !notice) return null;
  return <section className="space-y-3 rounded border border-line p-4 text-sm" aria-label="恢复后检查">
    <h2 className="font-semibold">恢复后检查</h2>
    {!!profiles.length && <details open={!!missing.length}>
      <summary className="cursor-pointer">模型连接 {profiles.length} · 缺少密钥 {missing.length}</summary>
      <div className="mt-2 max-h-64 divide-y divide-line overflow-auto">{profiles.map(profile => <div key={profile.id} className="flex items-center gap-3 py-2">
        <div className="min-w-0 flex-1 break-all">{profile.name} · {profile.model}
          <p className="text-xs text-ink-secondary">{profile.mode === 'local' ? '本机服务' : profile.mode === 'relay' ? '云端转发' : '自购直连'} · {profile.baseUrl}</p>
          <p className="text-xs">{profile.hasKey ? '已保存密钥' : profile.mode === 'local' ? '未填密钥（按需）' : '待补密钥'}</p>
        </div>
        <button className="work-command shrink-0" onClick={() => open({ kind: 'model', id: profile.id })}>核对连接</button>
      </div>)}</div>
    </details>}
    {!!files.length && <details><summary className="cursor-pointer">文件授权 · {files.length} 条记录</summary>
      <p className="my-2 text-xs text-ink-secondary">选择记录后重新授权原目录，核验只比较文件。离开文件页即释放授权。</p>
      <div className="max-h-64 divide-y divide-line overflow-auto">{files.map(({ target, label }) =>
        <button className="block w-full break-all py-2 text-left text-brand" key={target.kind + target.id} onClick={() => open(target)}>{label}</button>)}</div>
    </details>}
    {!!groups.length && <details open><summary className="cursor-pointer">本机 MCP · {groups.length} 个连接待绑定</summary>
      {groups.map(group => <RestoreMcp key={JSON.stringify([group[0].localConnectionId, group[0].localPackage?.id, group[0].localEntryPoint])}
        group={group} onSaved={name => setNotice(name + ' 已核对并加密保存。运行时仍需授权。')} />)}
    </details>}
    {!!paused.length && <details><summary className="cursor-pointer">暂停的触发器 {paused.length}</summary>
      <p className="mt-2 text-xs text-ink-secondary">在长任务的流程编排中核对输入与模型后再启用。</p>
      {paused.map(s => <p key={s.id} className="mt-2 break-all">{workflows?.find(w => w.id === s.workflowId)?.name ?? '原工作流'} · 修订 {s.workflowRevision} · 待处理 {s.pendingEvents?.length ?? 0} 条</p>)}
    </details>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
