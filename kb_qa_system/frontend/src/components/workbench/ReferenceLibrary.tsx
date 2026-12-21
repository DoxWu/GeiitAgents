import { Hint } from './Hint';
import { useState } from 'react';
import { BookOpen, Save, Trash2 } from 'lucide-react';
import { useWorkbenchStore } from '@/store/workbenchStore';

export function ReferenceLibrary({ valueName, valueContent, maxCharacters = 100000, disabled, onLoad }: {
  valueName: string;
  valueContent: string;
  maxCharacters?: number;
  disabled?: boolean;
  onLoad: (name: string, content: string) => void;
}) {
  const store = useWorkbenchStore();
  const [selectedId, setSelectedId] = useState('');
  const [search, setSearch] = useState('');
  const [segments, setSegments] = useState<{ id: string; start: number; end: number; revision: string }[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const selected = (store.referenceDocuments ?? []).find(item => item.id === selectedId);
  const options = (store.referenceDocuments ?? []).map(item => ({
    ...item,
    label: `${item.name} · ${new Date(item.updatedAt).toLocaleDateString()}`,
  }));

  const parts = segments.flatMap(part => {
    const item = options.find(item => item.id === part.id && item.updatedAt === part.revision);
    return item ? ['【' + item.name + ' · 字符 ' + (part.start + 1) + '–' + part.end + '】\n' + item.content.slice(part.start, part.end)] : [];
  });
  const combined = parts.join('\n\n');
  function add(id: string, start: number, end: number, revision: string) {
    if (!segments.some(part => part.id === id && part.start === start && part.end === end && part.revision === revision))
      setSegments([...segments, { id, start, end, revision }]);
  }
  async function save() {
    setError(''); setNotice('');
    try {
      const id = await store.saveReferenceDocument(valueName || '粘贴材料.txt', valueContent);
      setSelectedId(id); setNotice('材料已加密保存到本机资料库。');
    } catch (reason) { setError(reason instanceof Error ? reason.message : '保存材料失败。'); }
  }
  async function remove() {
    if (!selected || !window.confirm(`从本机加密资料库删除“${selected.name}”？已创建的任务记录不受影响。`)) return;
    setError(''); setNotice('');
    try { await store.removeReferenceDocument(selected.id); setSelectedId(''); setNotice('材料已从本机资料库删除。'); }
    catch (reason) { setError(reason instanceof Error ? reason.message : '删除材料失败。'); }
  }

  return <section className="grid gap-2 border-t border-line pt-3" aria-label="本机加密参考资料库">
    <div className="flex flex-wrap items-center gap-2">
      <BookOpen size={16} aria-hidden="true" />
      <label className="work-label min-w-48 flex-1">本机资料库<select aria-label="本机资料库" className="work-input" value={selectedId} disabled={disabled || !options.length} onChange={event => setSelectedId(event.target.value)}>
        <option value="">选择已保存的材料 · {options.length}/20</option>
        {options.map(item => <option key={item.id} value={item.id} disabled={item.content.length > maxCharacters}>{item.label}{item.content.length > maxCharacters ? ' · 超过当前任务上限' : ''}</option>)}
      </select></label>
      <button type="button" className="work-command" disabled={disabled || !valueContent.trim()} onClick={() => void save()}><Save size={15} />保存当前材料</button>
      <button type="button" className="work-icon" title="载入所选材料" aria-label="载入所选材料" disabled={disabled || !selected || selected.content.length > maxCharacters} onClick={() => selected && onLoad(selected.name, selected.content)}><BookOpen size={16} /></button>
      <button type="button" className="work-icon" title="删除所选材料" aria-label="删除所选材料" disabled={disabled || !selected} onClick={() => void remove()}><Trash2 size={16} /></button>
    </div>
    {!!options.length && <details className="text-xs"><summary className="cursor-pointer text-ink-secondary">搜索本机文本快照 · 多选引用</summary>
      <div className="mt-2 grid gap-2">
        <input className="work-input" aria-label="搜索资料库正文" placeholder="输入关键词定位原文片段" maxLength={150} value={search} onChange={e => setSearch(e.target.value)} />
        <div className="grid max-h-48 gap-2 overflow-auto">{options.map(item => {
          const needle = search.trim(), found = needle ? item.content.indexOf(needle) : 0;
          if (found < 0 && !item.name.includes(needle)) return null;
          const start = Math.max(0, found - 350), end = needle && found >= 0 ? Math.min(item.content.length, found + needle.length + 600) : item.content.length;
          return <div key={item.id} className="border border-line p-2"><strong>{item.name}</strong> · {start + 1}–{end}
            <p className="my-1 line-clamp-3 break-words text-ink-secondary">{item.content.slice(Math.max(0, found - 30), Math.max(0, found) + 100)}</p>
            <button type="button" className="work-command" disabled={disabled} onClick={() => add(item.id, start, end, item.updatedAt)}>加入{end - start === item.content.length ? '全文' : '片段'}</button></div>;
        })}</div>
        {segments.length > 0 && <div className="grid gap-1">{segments.map((part,i) => <button key={i} className="work-command justify-start" type="button" onClick={() => setSegments(segments.filter((_, n) => n !== i))}>移除 · {options.find(item => item.id === part.id && item.updatedAt === part.revision)?.name || '快照失效'} · {part.start + 1}–{part.end}</button>)}
          <button className="work-command" disabled={disabled || parts.length !== segments.length || combined.length > maxCharacters} type="button" onClick={() => { onLoad('组合材料.txt', combined); setSegments([]); }}>载入 {parts.length} 份引用 · {combined.length} / {maxCharacters} 字符</button>
        </div>}
      </div>
    </details>}
    <div><Hint label="参考资料保存">最多保存 20 份解析后的文本，随本机密钥库加密，不会自动发送；任务使用云端模型时仍需逐次授权。</Hint></div>
    {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    {notice && <p role="status" className="text-xs text-ink-secondary">{notice}</p>}
  </section>;
}
