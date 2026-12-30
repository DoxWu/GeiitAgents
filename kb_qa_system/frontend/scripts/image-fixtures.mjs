import { deflateSync } from 'node:zlib';

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const name = Buffer.from(type), checksum = Buffer.alloc(4); checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  const size = Buffer.alloc(4); size.writeUInt32BE(data.length);
  return Buffer.concat([size, name, data, checksum]);
}
export function largeGeneratedPng(width, height) {
  const scanlines = Buffer.alloc((width * 3 + 1) * height); let state = 0x7f4a7c15;
  for (let y = 0; y < height; y++) for (let x = 0; x < width * 3; x++) {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    scanlines[y * (width * 3 + 1) + x + 1] = state & 255;
  }
  const header = Buffer.alloc(13); header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(scanlines)), pngChunk('IEND', Buffer.alloc(0))]);
}
