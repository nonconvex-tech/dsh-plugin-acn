// 按序保留全部正文。以 UTF-8 JSON 大小控制请求，单条大结果也可跨段。
import type { TranscriptEntry } from './transcript.js';

export type Fragment = TranscriptEntry & { partial?: true };
export function bisect(entries: Fragment[]): [Fragment[], Fragment[]] | undefined {
  if (entries.length > 1) {
    const middle = Math.ceil(entries.length / 2);
    return [entries.slice(0, middle), entries.slice(middle)];
  }
  const entry = entries[0];
  if (!entry || entry.text.length < 2) return;
  let middle = Math.ceil(entry.text.length / 2);
  if (/[\uD800-\uDBFF]/u.test(entry.text.charAt(middle - 1))) middle++;
  if (middle === entry.text.length) return;
  return [[{ ...entry, partial: true, text: entry.text.slice(0, middle) }], [{ ...entry, partial: true, text: entry.text.slice(middle) }]];
}
export function* segments(entries: Fragment[], budget: number): Generator<Fragment[]> {
  let batch: Fragment[] = []; let size = 0;
  for (const entry of entries) {
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + 8;
    if (batch.length && size + bytes > budget) { yield batch; batch = []; size = 0; }
    const halves = bytes > budget ? bisect([entry]) : undefined;
    if (halves) { for (const half of halves) yield* segments(half, budget); }
    else { batch.push(entry); size += bytes; }
  }
  if (batch.length) yield batch;
}
