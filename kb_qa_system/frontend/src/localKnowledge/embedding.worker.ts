import { AutoModel, AutoTokenizer, env, FeatureExtractionPipeline, type FeatureExtractionPipeline as FeatureExtractor } from '@huggingface/transformers';
import wasmUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm?url';
import wasmModuleUrl from '../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs?url';
import { splitText, validateProfile, validateVector, type EmbeddingProfile } from './core';
import { prepareResources } from './resources';
import type { Reply, Request } from './protocol';

let extractor: FeatureExtractor | null = null;
let profile: EmbeddingProfile;
let busy = false;
const reply = (message: Reply) => self.postMessage(message);
const count = (text: string) => extractor!.tokenizer.encode(text, { add_special_tokens: true }).length;
async function embed(text: string): Promise<number[]> {
  if (count(text) > profile.maxTokens) throw new Error('输入超出模型 token 上限，请缩短查询。');
  const tensor = await extractor!(text, { pooling: profile.pooling, normalize: true });
  if (tensor.dims.length !== 2 || tensor.dims[0] !== 1 || tensor.dims[1] !== profile.dimensions) throw new Error('模型输出形状不兼容，无法建立索引。');
  return validateVector(Array.from(tensor.data, Number), profile.dimensions);
}
self.onmessage = async (event: MessageEvent<Request>) => {
  const request = event.data;
  if (busy) { reply({ id: request.id, type: 'error', message: '已有本地任务在运行。' }); return; }
  busy = true;
  const report = (message: string) => reply({ id: request.id, type: 'progress', message });
  try {
    if (request.type === 'init') {
      profile = validateProfile(request.profile);
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      env.useBrowserCache = false;
      env.useFSCache = false;
      env.useCustomCache = true;
      env.customCache = await prepareResources(profile, report);
      const nativeFetch = env.fetch;
      env.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), self.location.href);
        if (url.origin === self.location.origin && url.pathname.startsWith('/models/')) {
          throw new Error('模型缓存缺少已校验资源，请清除模型缓存后重试。');
        }
        return nativeFetch(input, init);
      };
      env.backends.onnx.wasm.numThreads = 1;
      env.backends.onnx.wasm.proxy = false;
      env.useWasmCache = false;
      env.backends.onnx.wasm.wasmPaths = { wasm: wasmUrl, mjs: wasmModuleUrl };
      report('正在初始化 CPU 模型并检查兼容性…');
      const options = { revision: profile.revision, dtype: profile.dtype, device: 'wasm' as const, local_files_only: true };
      const [model, tokenizer] = await Promise.all([
        AutoModel.from_pretrained(profile.repo, options),
        AutoTokenizer.from_pretrained(profile.repo, options),
      ]);
      extractor = new FeatureExtractionPipeline({ task: 'feature-extraction', model, tokenizer });
      const tokenizerLimit = Number(extractor.tokenizer.model_max_length);
      if (!Number.isFinite(tokenizerLimit) || profile.maxTokens > tokenizerLimit) {
        throw new Error('配置的 token 上限超过 tokenizer 支持范围，请降低 maxTokens，避免文本被截断。');
      }
      await embed(profile.queryPrefix + '本地查询 compatibility check');
      await embed(profile.passagePrefix + '本地文档 compatibility check');
      reply({ id: request.id, type: 'result', result: null });
    } else if (!extractor) throw new Error('请先启用本地模型。');
    else if (request.type === 'query') {
      if (!request.text.trim()) throw new Error('请输入查询内容。');
      reply({ id: request.id, type: 'result', result: await embed(profile.queryPrefix + request.text.trim()) });
    } else if (request.type === 'plan') {
      const ends = splitText(request.text, profile, count).map(part => part.end);
      reply({ id: request.id, type: 'result', result: ends });
    } else {
      const vectors: number[][] = [];
      for (const [i, text] of request.passages.entries()) {
        report(request.label + ' · 片段 ' + (i + 1) + '/' + request.passages.length);
        try { vectors.push(await embed(profile.passagePrefix + text)); }
        catch (error) { throw new Error(request.names[i] + '：' + (error instanceof Error ? error.message : '向量生成失败')); }
      }
      reply({ id: request.id, type: 'result', result: vectors });
    }
  } catch (error) {
    reply({ id: request.id, type: 'error', message: error instanceof Error ? error.message : '本地模型处理失败。' });
  } finally { busy = false; }
};
