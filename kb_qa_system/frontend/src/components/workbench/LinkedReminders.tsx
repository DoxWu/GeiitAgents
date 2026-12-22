import { useState } from 'react';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { Bell } from 'lucide-react';
import type { PersonalItem } from '@/personal/items';
import type { ReminderDraft } from '@/personal/reminderDraft';
import { reminderRules, reminderStatuses, type ReminderLink } from '@/personal/reminderLinks';
import { formatReminderDate } from '@/personal/reminderTime';
import { Hint } from './Hint';

interface Props {
  item: PersonalItem;
  links: ReminderLink[];
  draft?: ReminderDraft;
  signedIn: boolean;
  disabled: boolean;
  create: () => void;
  open: (link?: ReminderLink) => void;
  unlink: (link: ReminderLink) => void;
}

export function LinkedReminders({ item, links, draft, signedIn, disabled, create, open, unlink }: Props) {
  const pending = draft?.itemId === item.id;
  const closed = item.archivedAt || (item.kind === 'todo' && item.status !== 'open');
  return <section aria-label="关联提醒" className="mt-4 rounded-lg border border-line px-3 py-2.5">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="flex items-center gap-1 text-sm font-medium"><Bell size={15} />关联提醒<Hint label="关联提醒">仅关联本机已保存的版本。新提醒使用通用文案，若有未来截止时间会预填。提交前可修改，标题和正文不会自动复制。修改或删除本机事项不改变服务器计划。</Hint></h2>
      {signedIn ? <>
        <button className="work-command ml-auto" disabled={disabled} onClick={() => draft ? open() : create()}>{pending ? draft.attempt ? '核查原提交' : '继续提醒草稿' : draft ? '查看现有提醒草稿' : '添加邮件提醒'}</button>
        <button className="work-command" disabled={disabled} onClick={() => open()}>关联已有提醒</button>
      </> : <span className="text-xs text-ink-secondary">登录账号后可设置和查看邮件提醒。</span>}
    </div>
    {draft && <p className="mt-1 text-xs text-ink-secondary">{pending ? draft.attempt ? '提交结果未确认，请先核查，勿重复创建。' : '本机草稿 · 尚未提交' : '当前账号已有其他提醒草稿，请先处理该草稿再新建。'}</p>}
    {!!links.length && <p className="mt-1 text-xs text-ink-secondary">当前账号 · 上次同步的计划，查看时刷新。{closed && links.some(link => link.status === 'active') && <strong className="text-danger">本机事项已结束或归档，服务器仍有运行中的提醒。</strong>}</p>}
    {links.map(link => <div key={link.requestId} className="mt-2 flex flex-wrap items-center gap-2 border-t border-line pt-2">
      <div className="min-w-0 flex-1 basis-56">
        <p className="break-words text-sm"><span className="mr-2 font-medium">{reminderStatuses[link.status]}{link.archived && ' · 已归档'}</span>{link.subject}</p>
        <p className="mt-1 text-xs text-ink-secondary">{reminderRules[link.recurrence]}{link.nextRunAt && ' · ' + formatReminderDate(link.nextRunAt, link.timezone)} · 上次同步 {new Date(link.syncedAt).toLocaleString()}</p>
      </div>
      <button className="work-command" disabled={disabled} onClick={() => open(link)}>查看与管理</button>
      <button className="work-command" disabled={disabled} onClick={() => unlink(link)}>解除关联</button>
    </div>)}
  </section>;
}

export function ReminderBinding({ linkedItemId, suggestedItemId, disabled, open, attach }: {
  linkedItemId?: string;
  suggestedItemId?: string;
  disabled: boolean;
  open?: (id: string) => void;
  attach: (id: string) => void;
}) {
  const items = useWorkbenchStore(state => state.personalItems);
  const [choosing, setChoosing] = useState(false);
  const [choice, setChoice] = useState(suggestedItemId ?? '');
  if (!items?.length || !open) return null;
  const linked = items.find(item => item.id === linkedItemId);
  if (linked) return <button className="work-command mt-2 max-w-full" disabled={disabled} onClick={() => open(linked.id)}>
    <span className="truncate">打开本机{linked.kind === 'note' ? '笔记' : '待办'}：{linked.title}</span>
  </button>;
  if (!choosing) return <button className="work-command mt-2" disabled={disabled} onClick={() => setChoosing(true)}>关联本机记录</button>;
  return <fieldset disabled={disabled} className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
    <select aria-label="选择本机记录" className="work-input min-w-0 flex-1 basis-44" value={choice} onChange={event => setChoice(event.target.value)}>
      <option value="">请选择笔记或待办</option>
      {items.map(item => <option key={item.id} value={item.id}>{item.archivedAt && '已归档 · '}{item.kind === 'note' ? '笔记' : '待办'} · {item.title}</option>)}
    </select>
    <button className="work-command" disabled={!choice} onClick={() => attach(choice)}>确认关联</button>
    <button className="work-command" onClick={() => setChoosing(false)}>收起</button>
  </fieldset>;
}
