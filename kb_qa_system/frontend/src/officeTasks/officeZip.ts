import type JSZip from 'jszip';

interface StreamHelper {
  on(event: 'data', callback: (chunk: Uint8Array) => void): this;
  on(event: 'error', callback: (error: Error) => void): this;
  on(event: 'end', callback: () => void): this;
  pause(): this;
  resume(): this;
}
export interface ZipEntry extends JSZip.JSZipObject {
  _data?: { compressedSize: number; uncompressedSize: number };
  internalStream(type: 'uint8array'): StreamHelper;
}

export function readOfficeEntry(file: ZipEntry, budget: { used: number }, limit: number, total: number, label: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const stream = file.internalStream('uint8array'), chunks: Uint8Array[] = [];
    let length = 0, settled = false;
    const stop = (error: Error) => {
      if (settled) return;
      settled = true; stream.pause(); reject(error);
    };
    stream.on('data', chunk => {
      length += chunk.byteLength; budget.used += chunk.byteLength;
      if (length > limit || budget.used > total) { stop(new Error(label + ' 解压内容超过安全大小限制。')); return; }
      chunks.push(chunk);
    }).on('error', error => stop(new Error(`${label} 条目无法解压：${error.message}`))).on('end', () => {
      if (settled) return;
      settled = true;
      const output = new Uint8Array(length); let offset = 0;
      for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; }
      resolve(output);
    });
    stream.resume();
  });
}
