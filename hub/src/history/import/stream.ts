import { Unzip, UnzipInflate } from 'fflate';
import { exportConversation, type Conversation } from './clean';

/** Splits a JSON array of objects into its elements as it streams in, so a conversations.json of
 *  hundreds of megabytes never sits in memory whole: only the element being read does. */
export class ArrayStream {
  private dec = new TextDecoder();
  private depth = 0;
  private inStr = false;
  private esc = false;
  private buf: string[] = [];
  private started = false;
  private closed = false;
  out: string[] = [];

  push(bytes: Uint8Array, final = false) {
    this.scan(this.dec.decode(bytes, { stream: !final }));
  }

  private scan(s: string) {
    const re = /["\\{}[\]]/g;
    let from = 0;
    // A backslash at the previous chunk's end escapes exactly the next
    // character, even when it is an ordinary `n` rather than a quote/slash.
    if (this.esc && s.length) { re.lastIndex = 1; this.esc = false; }
    let m: RegExpExecArray | null;
    // Inside a string only a quote or a backslash matters; outside, brackets do.
    while ((m = re.exec(s))) {
      const ch = m[0];
      if (this.inStr) {
        if (ch === '\\') {
          if (m.index + 1 < s.length) re.lastIndex = m.index + 2;
          else this.esc = true;
        }
        else if (ch === '"') this.inStr = false;
        continue;
      }
      if (ch === '"') this.inStr = true;
      else if (ch === '[') { if (this.depth === 0 && !this.started) { this.started = true; this.depth = 1; from = re.lastIndex; } else this.depth++; }
      else if (ch === '{') { if (this.depth === 1) { this.buf = []; from = m.index; } this.depth++; }
      else if (ch === '}') {
        this.depth--;
        if (this.depth === 1) { this.buf.push(s.slice(from, re.lastIndex)); this.out.push(this.buf.join('')); this.buf = []; from = re.lastIndex; }
      } else if (ch === ']') {
        this.depth--;
        if (this.depth === 0) {
          this.closed = true;
          if (/\S/.test(s.slice(re.lastIndex))) throw new Error(NOT_AN_EXPORT);
        }
      }
    }
    if (this.depth > 1) this.buf.push(s.slice(from));
  }

  /** Called at the end of the input. A cut-off export is refused, not read as complete. */
  finish() {
    if (!this.closed || this.inStr || this.depth !== 0) throw new Error(INCOMPLETE);
  }

  take() {
    const o = this.out;
    this.out = [];
    return o;
  }
}

const WANT = /(^|\/)conversations(-\d+)?\.json$/;
const INCOMPLETE = 'This export is incomplete: its conversation list was cut short. Export it again and import that file.';
const NOT_AN_EXPORT = 'That file is not a conversation export: its conversation list has content after it.';

/** Every conversation in an export, one at a time. `file` is a .zip (read as a stream, entries inflated on the fly)
 *  or a conversations.json. `onProgress` gets the fraction of the file read so far. */
export async function readExport(file: Blob & { name?: string }, onConversation: (c: Conversation) => Promise<void> | void, onProgress?: (frac: number) => void) {
  const reader = file.stream().getReader();
  const isZip = !/\.json$/i.test(file.name ?? '');
  let read = 0;
  let found = 0;
  const pending: Conversation[] = [];
  const take = (as: ArrayStream) => {
    for (const text of as.take()) {
      const c = exportConversation(JSON.parse(text));
      if (c) pending.push(c);
    }
  };

  if (isZip) {
    const unzip = new Unzip();
    unzip.register(UnzipInflate);
    let error: unknown = null;
    unzip.onfile = (f) => {
      if (!WANT.test(f.name)) return;
      found++;
      const as = new ArrayStream();
      f.ondata = (err, data, final) => {
        if (err) { error = err; return; }
        try {
          as.push(data, final);
          take(as);
          if (final) as.finish();
        } catch (err) {
          error = err;
        }
      };
      f.start();
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        unzip.push(new Uint8Array(0), true);
        if (error) throw error instanceof Error ? error : new Error('That file is not a readable zip');
        break;
      }
      read += value.length;
      unzip.push(value, false);
      if (error) throw error instanceof Error ? error : new Error('That file is not a readable zip');
      while (pending.length) await onConversation(pending.shift()!);
      onProgress?.(Math.min(read / (file.size || 1), 1));
    }
    while (pending.length) await onConversation(pending.shift()!);
    if (!found) throw new Error('There is no conversations.json in that file. Is it a claude.ai or ChatGPT export?');
  } else {
    const as = new ArrayStream();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) { as.push(new Uint8Array(0), true); take(as); as.finish(); break; }
      read += value.length;
      as.push(value);
      take(as);
      while (pending.length) await onConversation(pending.shift()!);
      onProgress?.(Math.min(read / (file.size || 1), 1));
    }
    while (pending.length) await onConversation(pending.shift()!);
  }
  onProgress?.(1);
}
