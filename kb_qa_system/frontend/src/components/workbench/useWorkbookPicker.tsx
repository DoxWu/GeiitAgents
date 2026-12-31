import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileSpreadsheet } from 'lucide-react';
import { SheetPicker } from './SheetPicker';
import { useWorkbenchFence } from '@/hooks/useWorkbenchFence';
import { useAuthStore } from '@/store/authStore';
import { useWorkbenchStore } from '@/store/workbenchStore';
import { subscribeAccountServer } from '@/services/accountServer';
import { defaults, inspect, type Session, type SelectedSheet, type Fields } from './workbookPreview';

// A picker belongs to one editor/slot. Only an approved CSV leaves this hook.
// The File stays in memory for re-selection, never in a draft or task record.
export function useWorkbookPicker(active = true, limit = 100000) {
  const capture = useWorkbenchFence();
  const unlocked = useWorkbenchStore(s => s.unlocked);
  const userId = useAuthStore(s => s.isAuthenticated ? s.user?.id : undefined);
  const [source, setSource] = useState<{ file: File; fields: Fields }>();
  const [session, setSession] = useState<Session>();
  const [reading, setReading] = useState(false);
  const generation = useRef(0);
  const pending = useRef<(value?: SelectedSheet) => void>();
  const cancel = useCallback(() => {
    generation.current++;
    pending.current?.();
    pending.current = undefined;
    setSession(undefined); setReading(false);
  }, []);
  const reset = useCallback(() => { cancel(); setSource(undefined); }, [cancel]);
  useEffect(() => {
    reset();
    return subscribeAccountServer(reset);
  }, [active, unlocked, userId, reset]);
  useEffect(() => () => {
    generation.current++;
    pending.current?.();
    pending.current = undefined;
  }, []);

  async function pick(file: File): Promise<SelectedSheet | undefined> {
    if (!active || !unlocked) return;
    const reopen = source?.file === file;
    cancel();
    const current = capture(), version = generation.current;
    setReading(true);
    try {
      if (!file.size || file.size > 2_000_000) throw new Error('请选择 2 MB 内的非空 XLSX 文件。');
      const data = await file.arrayBuffer();
      if (!current() || generation.current !== version) return;
      const names: string[] = [];
      const initial = reopen ? source.fields : defaults();
      const preview = await inspect(data, initial, limit, names);
      if (!current() || generation.current !== version) return;
      if (!names.length && !preview.sheet) throw new Error(preview.error || '缺少可见工作表。');
      const fields = reopen ? initial : defaults(names[0] ?? '');
      // Preserve one-step import for a single, small, unambiguous sheet.
      if (!reopen && names.length <= 1 && preview.sheet && (preview.info?.rows ?? 0) <= 50) {
        setSource({ file, fields }); return preview.sheet;
      }
      return new Promise(resolve => {
        pending.current = resolve;
        setSession({
          file, data, names, fields, preview, limit,
          done: (sheet, selected) => {
            if (version !== generation.current) return;
            pending.current = undefined;
            setSession(undefined);
            if (!current() || !sheet || !selected) { resolve(undefined); return; }
            setSource({ file, fields: selected }); resolve(sheet);
          },
        });
      });
    } finally {
      if (generation.current === version) setReading(false);
    }
  }
  function controls(open: (file: File) => void, disabled = false) {
    return <>
      {source && !session && <button type="button" className="work-command" disabled={disabled || reading}
        title={source.file.name} onClick={() => open(source.file)}><FileSpreadsheet size={15} />重新选表或选区</button>}
      {session && active && unlocked && createPortal(<SheetPicker session={session} />, document.body)}
    </>;
  }
  return { pick, reset, controls, cancel, capture, reading, pending: reading || !!session };
}
