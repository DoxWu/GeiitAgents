import { useState } from 'react';
import { pageSize, type LibraryPage } from '@/api/library';

export function LibrarySearch({ page, count, disabled, organizations, onLoad }: {
  page: LibraryPage; count: number; disabled: boolean; organizations?: { id: number; name: string }[];
  onLoad: (page: LibraryPage) => void;
}) {
  const [query, setQuery] = useState(page.q);
  const find = (scope: string) => onLoad({ scope, q: query.trim(), offset: 0 });
  return <fieldset className="grid min-w-0 gap-2 text-xs" disabled={disabled}>
    {organizations && <select className="work-input" aria-label="仓库查看范围" value={page.scope} onChange={e => find(e.target.value)}>
      <option value="">全部可见范围</option><option value="0">仅全站共享</option>
      {organizations.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
    </select>}
    <div className="flex gap-1"><input className="work-input min-w-0 flex-1" aria-label="搜索共享资源" maxLength={100} value={query}
      placeholder="搜索共享资源" onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); find(page.scope); } }} />
      <button type="button" className="work-command" onClick={() => find(page.scope)}>搜索</button></div>
    {(page.offset > 0 || count > pageSize) && <div className="flex flex-wrap items-center justify-between gap-1">
      <button type="button" className="work-command" disabled={!page.offset} onClick={() => onLoad({ ...page, offset: page.offset - pageSize })}>上一页</button>
      第 {page.offset / pageSize + 1} 页
      <button type="button" className="work-command" disabled={count <= pageSize} onClick={() => onLoad({ ...page, offset: page.offset + pageSize })}>下一页</button>
    </div>}
  </fieldset>;
}
