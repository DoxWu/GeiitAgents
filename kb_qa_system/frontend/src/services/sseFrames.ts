type Event = { data: string; error: boolean };
/** Incremental SSE framing: CR/LF/CRLF, BOM via TextDecoder, multi-line data. */
export class SseFrames {
  private line = '';
  private data: string[] = [];
  private error = false;
  private afterCR = false;
  constructor(private emit: (event: Event) => void, private done: () => boolean) {}
  push(text: string) {
    for (const char of text) {
      if (this.done()) break;
      if (this.afterCR && char === '\n') { this.afterCR = false; continue; }
      this.afterCR = char === '\r';
      if (char === '\r' || char === '\n') this.consume(); else this.line += char;
    }
  }
  private consume() {
    const line = this.line; this.line = '';
    if (!line) { this.emit({ data: this.data.join('\n'), error: this.error }); this.data = []; this.error = false; return; }
    const colon = line.indexOf(':'), field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1); if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') this.data.push(value); else if (field === 'event') this.error = value === 'error';
  }
  finish() { if (!this.done()) { if (this.line) this.consume(); if (!this.done()) this.emit({ data: this.data.join('\n'), error: this.error }); } }
}
