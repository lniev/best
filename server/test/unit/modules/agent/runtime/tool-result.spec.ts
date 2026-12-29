import { z } from 'zod';
import { ToolResultPages } from '../../../../../src/modules/agent/runtime/tool-result.js';
import {
  ToolError,
  type AgentTool,
  type AgentIdentity,
} from '../../../../../src/modules/agent/runtime/tool-policy.js';

const identity: AgentIdentity = { userId: 1, conversationId: 'c', assistantId: 'a' };
const signal = new AbortController().signal;

function tool(overrides: Partial<AgentTool> = {}): AgentTool {
  return {
    name: 'source',
    description: 'Source tool',
    inputSchema: z.object({}),
    enabled: true,
    readOnly: true,
    authorize: () => true,
    execute: async () => null,
    ...overrides,
  };
}

describe('ToolResultPages', () => {
  it('leaves small and transient results untouched', () => {
    const pages = new ToolResultPages();
    expect(pages.fit('{"a":1}', 100, 'call-1', tool())).toBe('{"a":1}');
    const large = JSON.stringify('x'.repeat(100));
    expect(pages.fit(large, 10, 'call-2', tool({ transientResult: true }))).toBe(large);
    expect(pages.reader.available?.()).toBe(false);
  });

  it('exports only reader and fit and has a strict schema', () => {
    const pages = new ToolResultPages();
    expect(pages.reader.authorize(identity)).toBe(true);
    expect(pages.reader.inputSchema.safeParse({ callId: 'a', offset: 0 }).success).toBe(true);
    expect(pages.reader.inputSchema.safeParse({ callId: 'a', offset: 0, x: 1 }).success).toBe(false);
    expect(pages.reader.inputSchema.safeParse({ callId: 'bad id', offset: 0 }).success).toBe(false);
  });

  it('splits JSON text on code point boundaries and reassembles it', async () => {
    const pages = new ToolResultPages();
    const original = JSON.stringify('你好😀"\\\n'.repeat(4000));
    const authorize = vi.fn(() => true);
    const first = JSON.parse(pages.fit(original, 1024, 'call-1', tool({ authorize })));
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(1024);
    expect(first.data).toMatchObject({ truncated: true, format: 'json', offset: 0, callId: 'call-1', totalChars: original.length });
    expect(first.data.hint).toContain('read_tool_page');
    expect(first.data.hint).toContain('callId "call-1"');
    let content: string = first.data.content;
    let next: number | null = first.data.nextOffset;
    let guard = 100;
    while (next !== null && guard-- > 0) {
      const page = await pages.reader.execute(
        { callId: 'call-1', offset: next },
        identity,
        signal,
        () => {},
      );
      const data = (page as { data: { content: string; nextOffset: number | null } }).data;
      expect(data.nextOffset === null || data.nextOffset > next).toBe(true);
      content += data.content;
      next = data.nextOffset;
    }
    expect(guard).toBeGreaterThan(0);
    expect(content).toBe(original);
    expect(authorize).toHaveBeenCalled();
  });

  it('rejects unknown call ids, bad offsets and revoked tools', async () => {
    const pages = new ToolResultPages();
    let allowed = true;
    pages.fit(JSON.stringify('x'.repeat(1000)), 512, 'call-9', tool({ authorize: () => allowed }));
    await expect(pages.reader.execute({ callId: 'call-8', offset: 0 }, identity, signal, () => {})).rejects.toThrow(ToolError);
    await expect(pages.reader.execute({ callId: 'call-9', offset: 1 }, identity, signal, () => {})).rejects.toThrow('tool-invalid');
    allowed = false;
    await expect(pages.reader.execute({ callId: 'call-9', offset: 0 }, identity, signal, () => {})).rejects.toThrow('tool-denied');
  });

  it('rejects tiny budgets, duplicate ids and reader recursion', async () => {
    const pages = new ToolResultPages();
    const large = JSON.stringify('x'.repeat(2000));
    expect(() => pages.fit(large, 50, 'tiny', tool())).toThrow('tool-limit');
    pages.fit(large, 512, 'dup', tool());
    expect(() => pages.fit(large, 512, 'dup', tool())).toThrow('tool-duplicate');
    expect(() => pages.fit(large, 512, 'rec', pages.reader)).toThrow(ToolError);
    await expect(pages.reader.execute({ callId: 'dup', offset: 0 }, identity, signal, () => {})).resolves.toBeTruthy();
  });

  it('caps cached content and marks results above the limit', async () => {
    const pages = new ToolResultPages();
    const original = JSON.stringify('y'.repeat(600 * 1024));
    const first = JSON.parse(pages.fit(original, 512, 'big-1', tool()));
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(512);
    let content: string = first.data.content;
    let next: number | null = first.data.nextOffset;
    let hint = '';
    let guard = 100;
    while (next !== null && guard-- > 0) {
      const page = await pages.reader.execute({ callId: 'big-1', offset: next }, identity, signal, () => {});
      const data = (page as { data: { content: string; nextOffset: number | null; hint: string } }).data;
      content += data.content;
      next = data.nextOffset;
      hint = data.hint;
    }
    expect(guard).toBeGreaterThan(0);
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(512 * 1024);
    expect(original.startsWith(content)).toBe(true);
    expect(hint).toContain('cache limit');
    expect(first.data.totalChars).toBe(original.length);
  });
});
