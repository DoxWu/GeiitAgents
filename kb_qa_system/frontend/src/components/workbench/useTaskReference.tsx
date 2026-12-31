import { useCallback, useEffect, useRef, useState } from 'react';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { openReference, referenceExcerpt, referenceSnapshot } from '@/services/references';
import { useWorkbenchStore } from '@/store/workbenchStore';
import type { LocalDocument } from '@/types/workbench';
import { useWorkbookPicker } from './useWorkbookPicker';
import { ReferenceLibrary } from './ReferenceLibrary';
import { ReferenceReader } from './ReferenceReader';

type Options = {
  max: number;
  name?: string;
  content?: string;
  disabled: boolean;
  active: boolean;
  tables?: boolean;
  invalidate: () => void;
  apply: (name: string, content: string) => void;
  report: (error: string) => void;
};

async function readCsv(file: File): Promise<LocalDocument> {
  if (file.size > 400000) throw new Error('CSV 参考文件不能超过 400 KB。');
  let content;
  try { content = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()); }
  catch { throw new Error('请将 CSV 另存为 UTF-8 后再导入。'); }
  if (!content.trim() || content.includes('\0')) throw new Error('CSV 参考文件为空或内容无效。');
  return { name: file.name, content };
}

// Pending sources stay out of drafts, model requests and task records. Only
// explicit acceptance can replace an existing editable task reference.
export function useTaskReference({ max, name, content, active, disabled, tables, invalidate, apply, report }: Options) {
  const capture = useWorkbenchFence();
  const workbook = useWorkbookPicker(active && !!tables, max);
  const clearWorkbook = workbook.reset;
  const request = useRef(0);
  const [reading, setReading] = useState(false);
  const [pending, setPending] = useState<LocalDocument>();
  const [loaded, setLoaded] = useState<LocalDocument>();
  const [notice, setNotice] = useState('');
  const blocked = reading || !!pending;
  const cancel = useCallback(() => {
    request.current++;
    setReading(false); setPending(undefined);
  }, []);
  const reset = useCallback(() => { cancel(); clearWorkbook(); setLoaded(undefined); setNotice(''); }, [cancel, clearWorkbook]);
  useEffect(() => { if (!active) reset(); }, [active, reset]);
  function accept(doc: LocalDocument) {
    cancel(); invalidate(); report('');
    setLoaded(doc);
    setNotice(doc.warnings?.join(' ') ?? '');
    apply(doc.name, doc.content);
  }
  function browse(doc: LocalDocument) {
    cancel(); invalidate(); report('');
    setPending(doc);
  }
  async function open(file?: File) {
    if (!file || disabled) return;
    const current = capture(), version = ++request.current;
    invalidate(); report(''); setReading(true); setPending(undefined);
    try {
      const table = tables && /\.(xlsx|csv)$/i.test(file.name);
      if (table && /\.xlsx$/i.test(file.name)) {
        const sheet = await workbook.pick(file);
        if (sheet && current() && version === request.current) accept({ name: file.name, content: sheet.csv,
          warnings: ['工作表：' + sheet.sheetName + ' · ' + sheet.notice, '只引用选中数据，不含其他工作表、公式和样式。'] });
        return;
      }
      clearWorkbook();
      const doc = table ? await readCsv(file) : await openReference(file);
      if (!current() || version !== request.current) return;
      if (doc.content.length <= max) accept(doc);
      else if (table) throw new Error('表格参考材料最多 ' + max + ' 字符，请缩小表格。');
      else browse(doc);
    } catch (error) {
      if (current() && version === request.current) report(error instanceof Error ? error.message : '参考文件解析失败。');
    } finally { if (version === request.current) setReading(false); }
  }
  const source = pending ?? loaded;
  const controls = <div className="grid min-w-0 gap-2">
    {tables && workbook.controls(open, disabled || reading)}
    {reading && (!workbook.pending || workbook.reading) && <div className="flex items-center gap-2 text-xs"><span role="status">正在本机读取参考文件…</span>
      <button type="button" className="work-command" onClick={() => { workbook.cancel(); cancel(); }}>取消读取</button></div>}
    {pending && <>
      <p className="text-xs text-ink-secondary">选取下方文字替换任务材料。仅选段进入任务，保存当前材料会保存整份快照。</p>
      <ReferenceReader doc={pending} disabled={disabled} target="任务" cancel={cancel} onQuote={range => {
        const version = pending.snapshot;
        if (version && !useWorkbenchStore.getState().referenceDocuments.some(r => r.id === version.id && r.updatedAt === version.updatedAt)) {
          cancel(); report('快照已更新或删除，请重新选择。'); return;
        }
        const excerpt = referenceExcerpt(pending, range);
        if (excerpt.length > max) { report('所选文字超出本次任务容量，请缩小范围。'); return; }
        accept({ name: pending.name, content: excerpt, warnings: pending.warnings });
      }} />
    </>}
    {!blocked && loaded && (loaded.file || loaded.snapshot) && <button type="button" className="work-command justify-self-start"
      disabled={disabled} onClick={() => browse(loaded)}>从当前材料选段</button>}
    {!blocked && notice && <p role="status" className="text-xs text-ink-secondary">{notice}</p>}
    <ReferenceLibrary valueName={source?.name || name || '粘贴材料.txt'} valueContent={source?.content ?? content ?? ''}
      file={source?.file} location={source?.location} current={source?.snapshot} disabled={disabled || reading} maxCharacters={max}
      onBrowse={item => { clearWorkbook(); browse(referenceSnapshot(item)); }}
      onLoad={(name, content, item) => { clearWorkbook(); accept(item ? referenceSnapshot(item) : { name, content }); }} />
  </div>;
  return { open, controls, reset, blocked };
}
