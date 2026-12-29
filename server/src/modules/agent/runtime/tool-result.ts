import { z } from 'zod';
import type { AgentTool, AgentIdentity } from './tool-policy.js';
import { ToolError } from './tool-policy.js';

const MAX_CACHE_BYTES = 512 * 1024;
const PAGE_BYTES = 16 * 1024;
const CALL_ID = /^[a-zA-Z0-9_.:-]{1,128}$/;
const READER = 'read_tool_page';
const pageInput = z
  .object({ callId: z.string().regex(CALL_ID), offset: z.number().int().min(0) })
  .strict();
type Entry = { content: string; source: AgentTool; totalChars: number; cut: boolean; offsets: Set<number> };
const split = (text: string, end: number) => {
  if (end <= 0 || end >= text.length) return end;
  const c = text.charCodeAt(end - 1), d = text.charCodeAt(end);
  return c >= 0xd800 && c <= 0xdbff && d >= 0xdc00 && d <= 0xdfff ? end - 1 : end;
};

export class ToolResultPages {
  private cache = new Map<string, Entry>();
  private total = 0;
  readonly reader: AgentTool;

  constructor() {
    this.reader = {
      name: READER,
      description: 'Read one excerpt of a truncated JSON tool result by callId and offset.',
      inputSchema: pageInput,
      enabled: true,
      readOnly: true,
      authorize: (): boolean => true,
      available: () => this.cache.size > 0,
      execute: async (input, identity: Readonly<AgentIdentity>) => this.read(input, identity),
    };
  }

  private async read(input: Record<string, unknown>, identity: Readonly<AgentIdentity>) {
    const parsed = pageInput.safeParse(input);
    if (!parsed.success) throw new ToolError('tool-invalid');
    const { callId, offset } = parsed.data;
    const entry = this.cache.get(callId);
    if (!entry) throw new ToolError('tool-denied');
    if (!entry.offsets.has(offset)) throw new ToolError('tool-invalid');
    if (!entry.source.authorize(identity)) throw new ToolError('tool-denied');
    if (entry.source.available && !entry.source.available()) throw new ToolError('tool-denied');
    const end = this.furthest(entry, callId, offset, PAGE_BYTES);
    if (end < 0) throw new ToolError('tool-limit');
    entry.offsets.add(end);
    return this.build(entry, callId, offset, end);
  }

  private build(entry: Entry, callId: string, start: number, end: number) {
    const last = end >= entry.content.length;
    const where = `characters ${start}–${end} of ${entry.totalChars}`;
    return {
      ok: true,
      data: {
        truncated: true,
        format: 'json',
        content: entry.content.slice(start, end),
        offset: start,
        nextOffset: last ? null : end,
        callId,
        totalChars: entry.totalChars,
        hint: last
          ? `Excerpt (${where}) of the truncated JSON result. ` +
            (entry.cut
              ? 'It exceeds the cache limit; remaining content is unavailable.'
              : 'This is the last excerpt.')
          : `Excerpt (${where}). Call read_tool_page with callId "${callId}" and offset ${end} to continue.`,
      },
    };
  }

  private furthest(entry: Entry, callId: string, start: number, budget: number): number {
    const text = entry.content;
    const len = text.length;
    if (start >= len) return -1;
    const fits = (end: number) =>
      Buffer.byteLength(JSON.stringify(this.build(entry, callId, start, end))) <= budget;
    const at = (pos: number) => split(text, pos);
    if (!fits(at(start + 1))) return -1;
    let low = start + 1;
    let high = Math.min(len, start + budget);
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (fits(at(mid))) low = mid;
      else high = mid - 1;
    }
    return at(low) > start ? at(low) : -1;
  }

  fit(serialized: string, maxBytes: number, callId: string, tool: AgentTool): string {
    if (tool.transientResult === true) return serialized;
    if (this.cache.has(callId)) throw new ToolError('tool-duplicate');
    const bytes = Buffer.byteLength(serialized);
    if (bytes <= maxBytes) return serialized;
    if (tool === this.reader || !CALL_ID.test(callId)) throw new ToolError('tool-limit');
    const cut = bytes > MAX_CACHE_BYTES;
    let content = serialized;
    if (cut) {
      const prefix = Buffer.from(serialized.slice(0, split(serialized, MAX_CACHE_BYTES)));
      let end = MAX_CACHE_BYTES;
      while (end && (prefix[end] & 0xc0) === 0x80) end--;
      content = prefix.toString('utf8', 0, end);
    }
    const entry: Entry = { content, source: tool, totalChars: serialized.length, cut, offsets: new Set([0]) };
    const size = Buffer.byteLength(content);
    this.evict(size);
    this.cache.set(callId, entry);
    this.total += size;
    const end = this.furthest(entry, callId, 0, maxBytes);
    if (end < 0) {
      this.cache.delete(callId);
      this.total -= size;
      throw new ToolError('tool-limit');
    }
    entry.offsets.add(end);
    return JSON.stringify(this.build(entry, callId, 0, end));
  }

  private evict(bytes: number) {
    while (this.total + bytes > MAX_CACHE_BYTES && this.cache.size > 0) {
      const oldest = this.cache.keys().next().value!;
      this.total -= Buffer.byteLength(this.cache.get(oldest)!.content);
      this.cache.delete(oldest);
    }
  }
}
