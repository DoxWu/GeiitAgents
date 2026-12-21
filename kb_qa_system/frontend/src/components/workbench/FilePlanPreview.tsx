import { useState } from 'react';
import { planStatus, type RenamePlan } from '@/fileOrganizer/plan';

const pageSize = 50;
type Filter = 'all' | 'ready' | 'skipped' | 'permission' | 'review' | 'completed';
const filters: [Filter, string][] = [['all', '全部'], ['ready', '可整理'], ['skipped', '跳过'], ['permission', '待授权'], ['review', '待核对'], ['completed', '已完成']];
function category(item: RenamePlan): Filter {
  return ['unchanged', 'invalid', 'conflict'].includes(item.status) ? 'skipped' : item.status as Filter;
}

export function FilePlanPreview({ plan, excluded, onChange, busy, undo }: {
  plan: RenamePlan[]; excluded: Set<RenamePlan>; onChange: (next: Set<RenamePlan>) => void; busy: boolean; undo: boolean;
}) {
  const [filter, setFilter] = useState<Filter>('all'), [page, setPage] = useState(1);
  const filtered = filter === 'all' ? plan : plan.filter(row => category(row) === filter);
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize)), current = Math.min(pages, page);
  const canChoose = !busy && !undo && filtered.some(row => row.status === 'ready');
  function toggle(items: RenamePlan[], include: boolean) {
    const next = new Set(excluded);
    for (const row of items) if (row.status === 'ready') {
      if (include) next.delete(row); else next.add(row);
    }
    onChange(next);
  }
  return <>
    <nav className="my-3 flex flex-wrap gap-2" aria-label="清单状态筛选">
      {filters.map(([value, label]) => {
        const count = value === 'all' ? plan.length : plan.filter(row => category(row) === value).length;
        return count || filter === value ? <button key={value} className="work-command" aria-pressed={filter === value}
          onClick={() => { setFilter(value); setPage(1); }}>{label} {count}</button> : null;
      })}
    </nav>
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {!undo && <><button className="work-command" disabled={!canChoose} onClick={() => toggle(filtered, true)}>全选可整理项</button>
        <button className="work-command" disabled={!canChoose} onClick={() => toggle(filtered, false)}>清空选择</button></>}
      {pages > 1 && <><button className="work-command" disabled={current <= 1} onClick={() => setPage(current - 1)}>清单上一页</button>
        第 {current}/{pages} 页<button className="work-command" disabled={current >= pages} onClick={() => setPage(current + 1)}>清单下一页</button></>}
    </div>
    <div className="mt-3 overflow-x-auto"><table className="w-full table-fixed text-sm"><caption className="sr-only">文件整理变更清单</caption>
      <thead><tr>{['当前文件', '目标文件名', '状态与原因'].map(label => <th key={label} className="border border-line p-2 text-left">{label}</th>)}</tr></thead>
      <tbody>{filtered.slice((current - 1) * pageSize, current * pageSize).map((item, index) => <tr key={index}>
        <td className="break-all border border-line p-2">{item.status === 'ready' && !undo && <input type="checkbox" className="mr-2" disabled={busy}
          aria-label={'整理 ' + item.source} checked={!excluded.has(item)} onChange={event => toggle([item], event.target.checked)} />}{item.source}</td>
        <td className="break-all border border-line p-2">{item.target || '—'}</td>
        <td className="break-all border border-line p-2">{planStatus[item.status]}{item.reason && ' · ' + item.reason}</td>
      </tr>)}</tbody>
    </table></div>
  </>;
}
