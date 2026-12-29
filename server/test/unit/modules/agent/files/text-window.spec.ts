import { describe, expect, it } from 'vitest';
import {
  readWindow,
  searchWindow,
} from '../../../../../src/modules/agent/files/text-window.js';

function collect(
  text: string,
  line: number,
  column: number,
  maxLines = 100,
): string[] {
  const chunks: string[] = [];
  let page = readWindow(text, line, column, maxLines),
    i = 0;
  for (;;) {
    if (++i > 60) throw new Error('window loop did not terminate');
    expect(Buffer.byteLength(JSON.stringify(page.content))).toBeLessThanOrEqual(
      8000,
    );
    expect(page.content).not.toMatch(/\p{Cs}/u);
    chunks.push(page.content);
    if (!page.next) return chunks;
    page = readWindow(text, page.next.line, page.next.column, maxLines);
  }
}

describe('text-window', () => {
  it('readWindow uses 1-based line/column and handles CRLF', () => {
    const text = 'abc\r\ndef\r\n\r\n';
    expect(readWindow(text, 1, 3)).toEqual({
      content: 'c\r\ndef\r\n\r\n',
      line: 1,
      column: 3,
      next: null,
    });
    expect(readWindow(text, 4, 1)).toEqual({
      content: '',
      line: 4,
      column: 1,
      next: null,
    });
    expect(collect(text, 2, 3, 1)).toEqual(['f\r\n', '\r\n']);
  });

  it('readWindow splits oversized mixed unicode single line without breaking surrogates', () => {
    const text = '中文😀"\\\t\n'.repeat(900) + 'x';
    const chunks = collect(text, 1, 1);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(text);
    expect(collect('😀'.repeat(3000), 1, 1).join('')).toBe('😀'.repeat(3000));
  });

  it('readWindow continuation when newline has no room at page end', () => {
    const text = 'X'.repeat(7998) + '\ny';
    const first = readWindow(text, 1, 1);
    expect(first.content).toBe('X'.repeat(7998));
    expect(Buffer.byteLength(JSON.stringify(first.content))).toBe(8000);
    expect(first.next).toEqual({ line: 1, column: 7999 });
    expect(collect(text, first.next!.line, first.next!.column)).toEqual([
      '\ny',
    ]);
  });

  it('searchWindow treats literal metacharacters as text, mixed languages, case and context', () => {
    expect(searchWindow('a [b] (c) 100%_ \\d', '[]%_', 10)).toEqual([]);
    expect(searchWindow('x []%_ Y []%_', '[]%_', 1)).toEqual([
      { line: 1, column: 3, excerpt: 'x []%_ Y []%_' },
    ]);
    const long = '中'.repeat(70);
    const line = `${long} [Hi] 中文 😀 ÄÖ`;
    const text = `${line}\nfoo\nbar [hi] 中文`;
    expect(searchWindow(text, '[HI]', 10)).toEqual([
      { line: 1, column: 72, excerpt: line.slice(11, 134) },
      { line: 3, column: 5, excerpt: 'bar [hi] 中文' },
    ]);
  });
});
