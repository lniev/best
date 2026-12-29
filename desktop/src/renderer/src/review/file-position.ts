import type { FileTarget } from "./review";

export const pageSize = 2000;

// Orca 1.4.214 editor/monaco/monaco-reveal-range.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). Links use one-based coordinates,
// including the valid cursor position just beyond a line's final character.
export function clampPosition(value: number, limit: number) {
  return Math.min(Math.max(1, value), Math.max(1, limit));
}

export function columnOffset(text: string, column = 1) {
  const offset = clampPosition(column, text.length + 1) - 1;
  // Don't split an astral character across DOM nodes or place the cursor inside it.
  const unit = text.charCodeAt(offset);
  return offset > 0 && unit >= 0xdc00 && unit <= 0xdfff ? offset - 1 : offset;
}

// Adapted from Orca 1.4.214 editor/diff/sections/diff-line-stats.ts.
// Store offsets only at page breaks, even for files with many short lines.
export function numberLines(content: string) {
  let count = 0;
  const offsets = [0];
  for (let index = 0; index < content.length; index++) {
    if (content.charCodeAt(index) !== 10) continue;
    count++;
    if (count % pageSize === 0 && index + 1 < content.length)
      offsets.push(index + 1);
  }
  if (content && !content.endsWith("\n")) count++;
  return { count, offsets };
}

export function filePosition(
  content: string,
  lines: ReturnType<typeof numberLines>,
  target: FileTarget,
) {
  if (!target.line || !lines.count) return;
  const line = clampPosition(target.line, lines.count);
  const page = Math.floor((line - 1) / pageSize);
  let from = lines.offsets[page];
  for (let n = page * pageSize + 1; n < line; n++)
    from = content.indexOf("\n", from) + 1;
  const lf = content.indexOf("\n", from);
  const to = lf < 0 ? content.length : lf - Number(content[lf - 1] === "\r");
  if (from === 0 && content.startsWith("\uFEFF")) from++;
  const column = columnOffset(content.slice(from, to), target.column) + 1;
  return { page, line, column, from, to, anchor: from + column - 1 };
}
