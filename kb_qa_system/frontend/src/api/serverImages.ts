import { apiClient } from '@/api/client';
import { generatedImageFromDataUrl, receivedBatch } from '@/services/generatedImages';
import type { GeneratedWorkImage, WorkImage } from '@/types/workbench';
import { imageSizeValue, validateImagePrompt, imageOutputFields, type ImageOutputOptions, type ImageSize } from '@/services/imageGeneration';
import { imageReferenceData } from '@/services/imageRequest';

export interface ServerImageModel { id: string; model: string }

export async function listServerImageModels(): Promise<ServerImageModel[]> {
  const result = await apiClient.get<{ models: ServerImageModel[] }>('/private-models/server-images');
  // Older deployments may return an empty body or a bare array. Never feed
  // an undefined catalogue into embedded generators (including PowerPoint).
  const models = Array.isArray(result) ? result : result?.models;
  if (!Array.isArray(models)) return [];
  return models.filter((item): item is ServerImageModel => typeof item?.id === 'string' && !!item.id.trim()
    && typeof item.model === 'string' && !!item.model.trim());
}

interface ServerImageResponse { data_url: string; additional_images?: string[]; model?: string; recovery_ticket?: string }
export class ImageRecovery extends Error {
  constructor(readonly ticket: string, readonly model: string) {
    super(model + ' 已返回图片，但下载失败。请在 10 分钟内只重试下载，无需再次生成。');
  }
}
export async function recoverServerImage(ticket: string, signal: AbortSignal) {
  const result = await apiClient.post<ServerImageResponse>('/private-models/server-images/recover', { ticket }, { signal, cache: 'no-store', redirect: 'error' });
  return generatedImageFromDataUrl(result.data_url, 'server-generated-image.png');
}

export async function generateServerImage(endpointId: string, prompt: string, consent: boolean, signal: AbortSignal, size?: ImageSize, references?: WorkImage[], output?: ImageOutputOptions, fallbackId?: string, actualModel?: (model: string) => void): Promise<GeneratedWorkImage> {
  if (!consent) throw new Error('发送图片描述及参考图到服务端模型前需要明确授权。');
  const referenceImages = imageReferenceData(references);
  const result = await apiClient.post<ServerImageResponse>('/private-models/server-images/generate', {
    endpoint_id: endpointId, ...(fallbackId ? { fallback_id: fallbackId } : {}), prompt: validateImagePrompt(prompt), consent, size: imageSizeValue(size), ...imageOutputFields(output, referenceImages), ...(referenceImages.length ? { reference_images: referenceImages } : {}),
  }, { signal, cache: 'no-store', redirect: 'error' });
  if (result.model) actualModel?.(result.model);
  if (result.recovery_ticket) throw new ImageRecovery(result.recovery_ticket, result.model ?? endpointId);
  return receivedBatch(result, 'server-generated-image.png');
}
