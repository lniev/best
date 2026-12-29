import { JSONRPCMessageSchema } from '@modelcontextprotocol/core';
import { createParser } from 'eventsource-parser';
import { bounded, fail } from './errors.js';

export const MAX_BYTES = 512 * 1024;
export type Reply =
  | { id: number; result: Record<string, unknown> }
  | { id: number | undefined; error: number };

// JSON.parse silently accepts duplicate keys. Reject them and cap nesting
// before sending any untrusted data into recursive protocol validators.
function inspect(text: string) {
  const stack: Set<string>[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '{' || ch === '[') {
      if (stack.length >= 32) fail();
      stack.push(new Set());
    } else if (ch === '}' || ch === ']') {
      stack.pop();
    } else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === '\\') i++;
      }
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] === ':') {
        const key: string = JSON.parse(text.slice(start, i + 1));
        const keys = stack.at(-1);
        if (
          !keys ||
          keys.has(key) ||
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        )
          fail();
        keys.add(key);
      }
    }
  }
}

// Only responses and bounded non-authoritative progress are accepted.
// In particular a tool-list change closes the binding, even while idle.
export function decode(text: string): Reply | undefined {
  inspect(text);
  const raw: unknown = JSON.parse(text, (_, value: unknown) => {
    if (
      typeof value === 'number' &&
      (!Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)))
    )
      fail();
    if (typeof value === 'string' && /\p{Surrogate}/u.test(value)) fail();
    return value;
  });
  const parsed = JSONRPCMessageSchema.safeParse(raw);
  if (!parsed.success) fail();
  const msg = parsed.data;
  if ('method' in msg) {
    if ('id' in msg || msg.method !== 'notifications/progress') fail();
    return;
  }
  if ('error' in msg) {
    if (msg.id !== undefined && typeof msg.id !== 'number') fail();
    return { id: msg.id, error: msg.error.code };
  }
  if (typeof msg.id !== 'number') fail();
  return { id: msg.id, result: msg.result };
}

// Cap before decoding, including the no-newline case. Splitting on the
// ASCII LF byte preserves partial multi-byte sequences across reads.
export async function readLines(
  source: AsyncIterable<Uint8Array>,
  receive: (reply: Reply | undefined) => void,
) {
  const buffer = Buffer.alloc(MAX_BYTES);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  for await (const chunk of source) {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      if (length + end - start > MAX_BYTES) fail();
      buffer.set(chunk.subarray(start, end), length);
      length += end - start;
      if (lf < 0) break;
      const line = decoder.decode(buffer.subarray(0, length));
      length = 0;
      if (line.includes('\r') && line.indexOf('\r') !== line.length - 1) fail();
      receive(decode(line));
      start = lf + 1;
    }
  }
  fail();
}

export async function readResponse(
  response: Response,
  signal: AbortSignal,
  mode: 'json' | 'sse' | 'empty' | 'probe',
) {
  const reader = response.body?.getReader();
  if (!reader) {
    if (mode === 'empty' || mode === 'probe') return;
    fail();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let text = '';
  let result: Reply | undefined;
  let events = 0;
  const parser = createParser({
    maxBufferSize: MAX_BYTES,
    onError: () => fail(),
    onEvent: (event) => {
      if (
        ++events > 128 ||
        result ||
        (event.event && event.event !== 'message')
      )
        fail();
      if (event.data) result = decode(event.data);
    },
  });
  try {
    while (true) {
      const next = await bounded(signal, () => reader.read());
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_BYTES || (mode === 'empty' && bytes > 0)) fail();
      const part = decoder.decode(next.value, { stream: true });
      if (mode === 'sse') {
        parser.feed(part);
        if (result) return result;
      } else {
        text += part;
      }
    }
    text += decoder.decode();
    if (mode === 'empty' || (!bytes && mode === 'probe')) return;
    if (mode === 'sse') fail();
    const reply = decode(text);
    if (!reply) fail();
    return reply;
  } finally {
    void reader.cancel().catch(() => {});
  }
}
