import type { WorkMessage, ModelProfile } from '@/types/workbench';

type Turn = Pick<WorkMessage, 'role' | 'content' | 'images'>;
export function chatRequest(turns: Turn[], onlyNew: boolean, profile?: ModelProfile) {
  let imageCount = 0, omitted = 0, chars = 0, imageBytes = 0;
  const messages = turns.map(({ role, content, images }, index) => {
    chars += content.length;
    if (onlyNew && index < turns.length - 1 && images?.length) {
      omitted += images.length;
      return { role, content: content || '[历史图片未发送]' };
    }
    if (!images?.length) return { role, content };
    imageCount += images.length;
    return { role, content: [{ type: 'text' as const, text: content }, ...images.map(image => {
      imageBytes += image.dataUrl.length;
      return { type: 'image_url' as const, image_url: { url: image.dataUrl } };
    })] };
  });
  const body = !profile ? { messages } : { model: profile.model, messages, max_tokens: profile.maxTokens,
    ...(profile.mode === 'relay' ? { base_url: profile.baseUrl } : { stream: true }) };
  // Skip re-encoding potentially large base64 on every keystroke. URLs here are validated ASCII data URLs.
  const bytes = imageBytes + new TextEncoder().encode(JSON.stringify(body, (key, value) => key === 'url' ? '' : value)).length;
  const maxBytes = !profile || profile.mode === 'relay' ? 6 * 1024 * 1024 : undefined;
  const tooLong = turns.length > 98 || chars > 200000 || turns.some(t => t.content.length > 100000);
  return { messages, bytes, chars, imageCount, omitted, maxBytes, tooLong };
}

export function continuationDraft(turns: Turn[]) {
  const recent = turns.slice(-12).map(t => (t.role === 'user' ? '用户：' : '助手：') +
    (t.content.length > 500 ? t.content.slice(0, 320) + ' … ' + t.content.slice(-160) : t.content) + (t.images?.length ? ' [省略图片]' : ''));
  return '原对话摘录（仅最近 ' + recent.length + ' 条，已省略图片及较长段落中部，请核对后再发送）\n' + recent.join('\n') + '\n\n接下来：';
}
