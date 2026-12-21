import type { PptxDesignDeck } from '@/officeTasks/pptxDesign';
import { useWorkbenchStore } from '@/store/workbenchStore';

export async function saveRunSlides(deck: PptxDesignDeck, active: () => boolean) {
  const { splitDeck } = await import('@/officeTasks/pptxSnapshot');
  const { images, slides } = splitDeck(deck);
  if (!active()) return;
  const store = useWorkbenchStore.getState(), id = crypto.randomUUID();
  store.updateProject(id, { id, title: deck.title, kind:'slides', images, updatedAt:new Date().toISOString(),
    content:JSON.stringify({ ...deck, slides, selectedSlide:slides[0].id }) });
  await store.retryStorage();
  return '已保存 ' + slides.length + ' 页。请在「文档生成 → PowerPoint → 本机草稿」中打开。';
}

export function downloadRunFile(name: string, bytes: Uint8Array, mime: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type:mime }));
  link.download = name;
  document.body.appendChild(link);
  try { link.click(); } finally { link.remove(); setTimeout(() => URL.revokeObjectURL(link.href), 30_000); }
}
