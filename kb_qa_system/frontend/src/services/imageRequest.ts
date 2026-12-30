import type { WorkImage } from '@/types/workbench';
import { validateWorkImage } from './workbenchImages';
import { imageOutputFields, requireImageOutputModel, type ImageOutputOptions } from './imageGeneration';

export const IMAGE_EDIT_PATH = '/api/v1/services/aigc/multimodal-generation/generation';

export function imageReferenceData(images: WorkImage[] = []): string[] {
  if (!Array.isArray(images) || images.length > 2) throw new Error('生图最多可发送2张参考图片。');
  images.forEach(validateWorkImage);
  return images.map(image => image.dataUrl);
}

export function isDashScopeImageEndpoint(url: URL): boolean {
  return ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com'].includes(url.hostname)
    || /^[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com$/.test(url.hostname);
}

// Preserve the configured origin: credentials never move to another host.
export function imageRequest(baseUrl: string, model: string, prompt: string, size: string, references: string[], output?: ImageOutputOptions): { url: string; body: BodyInit; json: boolean } {
  const url = new URL(baseUrl);
  const fields = imageOutputFields(output, references);
  requireImageOutputModel(model, output);
  if (isDashScopeImageEndpoint(url)) {
    if (fields.output_format) throw new Error('百炼原生生图接口不支持SVG/GIF输出，请选择兼容的生图连接。');
    url.pathname = IMAGE_EDIT_PATH;
    return { url: url.href, json: true, body: JSON.stringify({ model, input: { messages: [{ role: 'user', content: [...references.map(image => ({ image })), { text: prompt }] }] }, parameters: { n: 1, size: size.replace('x', '*'), prompt_extend: false, watermark: false } }) };
  }
  if (!references.length) return { url: `${baseUrl}/images/generations`, json: true, body: JSON.stringify({ model, prompt, n: 1, size, ...(/^gpt-image-/i.test(model) ? {} : { response_format: 'b64_json' }), ...fields }) };
  const body = new FormData();
  for (const [key, value] of Object.entries({ model, prompt, n: '1', size, ...(/^gpt-image-/i.test(model) ? {} : { response_format: 'b64_json' }) })) body.append(key, value);
  references.forEach((dataUrl, index) => {
    const [header, encoded] = dataUrl.split(','), mime = header.slice(5, -7);
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    body.append(references.length === 1 ? 'image' : 'image[]', new Blob([bytes], { type: mime }), `reference-${index + 1}.${mime === 'image/jpeg' ? 'jpg' : mime.slice(6)}`);
  });
  return { url: `${baseUrl}/images/edits`, body, json: false };
}

export function imageResults(payload: unknown): { b64_json?: unknown; url?: unknown }[] {
  const value = payload as { data?: { b64_json?: unknown; url?: unknown }[]; output?: { choices?: { message?: { content?: { image?: unknown }[] } }[] } };
  if (Array.isArray(value?.data)) return value.data.slice(0, 8).filter(item => !!item && typeof item === 'object');
  const choices = value?.output?.choices;
  if (!Array.isArray(choices)) return [];
  const images = [];
  for (const choice of choices) {
    const parts = choice?.message?.content;
    if (Array.isArray(parts)) for (const part of parts) if (typeof part?.image === 'string') {
      images.push({ url: part.image });
      if (images.length === 8) return images;
    }
  }
  return images;
}

export function imagePending(payload: unknown) {
  const p = payload as { status?: unknown; task_status?: unknown; output?: { task_status?: unknown; status?: unknown } };
  return [p?.status, p?.task_status, p?.output?.task_status, p?.output?.status].some(v =>
    typeof v === 'string' && /^(pending|queued|running|processing|in_progress|submitted|accepted)$/i.test(v.trim()));
}

export const IMAGE_REQUEST_ERRORS: Record<string, string> = {
  IMAGE_RESULT_PENDING: '供应商已受理异步任务，尚未返回图片。请到供应商任务记录查看进度或下载结果，工作台不会自动重发生图请求。',
  IMAGE_RESULT_EXPIRED: '供应商返回的图片地址已失效或无权访问。请从供应商记录取回原图，无需再次生图。',
  IMAGE_EDIT_QUOTA: '参考图编辑调用被百炼的“仅使用免费额度”限制拦截，请检查该模型的可用额度和调用设置。',
  IMAGE_REFERENCE_UNSUPPORTED: '参考图生成请求被拒绝，请确认所选模型支持图片编辑及当前接口格式；参考图未被丢弃重试。',
  IMAGE_REQUEST_REJECTED: '图像服务拒绝了请求参数、画布尺寸或参考图格式。若使用4K画布，请确认模型支持所选宽高；参考图请求还需支持图片输入。',
  IMAGE_AUTH_REJECTED: '图像服务拒绝认证，请检查 API Key 和模型权限。',
  IMAGE_RATE_LIMIT: '图像服务额度或速率已达上限。',
  IMAGE_RESULT_TOO_LARGE: '模型已经返回图片，但单张图片超过64 MiB接收上限。请降低输出尺寸后重试。',
  IMAGE_RESULT_INVALID_FORMAT: '模型已返回结果，但图片不是有效的PNG、JPEG、WebP、SVG或GIF文件。',
  IMAGE_OUTPUT_UNSUPPORTED: '所选模型或接口不支持当前SVG/GIF格式，或动画参数无效。',
  IMAGE_RESULT_DOWNLOAD_FAILED: '模型已返回图片地址，但工作台无法安全下载该图片。请从供应商记录取回原图，或检查下载网络和重定向设置。',
  IMAGE_RESPONSE_TOO_LARGE: '模型返回数据超过88 MiB传输上限。请使用图片地址响应或降低输出尺寸。',
};

export function imageRequestError(status: number, body: Uint8Array, references: boolean): Error {
  let code: unknown;
  try { const payload = JSON.parse(new TextDecoder().decode(body)); code = payload?.code ?? payload?.error?.code; } catch { /* Never display arbitrary provider bodies. */ }
  const key = code === 'AllocationQuota.FreeTierOnly' ? 'IMAGE_EDIT_QUOTA'
    : status === 401 || status === 403 ? 'IMAGE_AUTH_REJECTED'
    : status === 429 ? 'IMAGE_RATE_LIMIT'
    : [400, 422].includes(status) ? 'IMAGE_REQUEST_REJECTED'
    : references && [404, 405, 415].includes(status) ? 'IMAGE_REFERENCE_UNSUPPORTED' : '';
  const mapped = key;
  return new Error(IMAGE_REQUEST_ERRORS[mapped] ?? '生图接口请求失败或未返回可用图片，请检查模型、接口兼容性和跨域设置。');
}
