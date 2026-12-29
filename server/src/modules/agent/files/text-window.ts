const MAX_BYTES = 8000;
const CTX = 60; // code points of context on each side of a hit

interface Row {
  chars: string[];
  newline: boolean;
}

/** Split on \n only; lines carry no newline, so CRLF's \r stays with its line. */
function splitLines(text: string): Row[] {
  const out: Row[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push({ chars: Array.from(text.slice(start, i)), newline: true });
      start = i + 1;
    }
  }
  out.push({ chars: Array.from(text.slice(start)), newline: false });
  return out;
}

/** UTF-8 length of JSON.stringify(ch) minus the two quotes, for a single code point. */
function jsonSize(ch: string): number {
  return Buffer.byteLength(JSON.stringify(ch)) - 2;
}

export function readWindow(
  text: string,
  line = 1,
  column = 1,
  maxLines = 100,
): {
  content: string;
  line: number;
  column: number;
  next: { line: number; column: number } | null;
} {
  const rows = splitLines(text);
  if (
    line < 1 ||
    line > rows.length ||
    column < 1 ||
    column > rows[line - 1].chars.length + 1
  ) {
    throw new RangeError();
  }

  const out: string[] = [];
  let used = 2; // enclosing quotes
  let next: { line: number; column: number } | null = null;

  outer: for (let ln = line - 1; ln < rows.length; ln++) {
    const { chars, newline } = rows[ln];
    const startCol = ln === line - 1 ? column - 1 : 0;
    if (ln - (line - 1) >= maxLines) {
      // Text fully consumed at the trailing empty final line: no next.
      const atEndEmpty =
        ln === rows.length - 1 && chars.length === 0 && startCol === 0;
      if (!atEndEmpty) next = { line: ln + 1, column: 1 };
      break;
    }
    for (let c = startCol; c < chars.length; c++) {
      const ch = chars[c];
      const size = jsonSize(ch);
      if (used + size > MAX_BYTES) {
        next = { line: ln + 1, column: c + 1 };
        break outer;
      }
      out.push(ch);
      used += size;
    }
    if (newline) {
      const nlSize = Buffer.byteLength(JSON.stringify('\n')) - 2; // 2
      if (used + nlSize > MAX_BYTES) {
        // Newline not emitted: resume right after the last char of this line.
        next = { line: ln + 1, column: chars.length + 1 };
        break;
      }
      out.push('\n');
      used += nlSize;
    }
  }
  return { content: out.join(''), line, column, next };
}

export function searchWindow(
  text: string,
  query: string,
  limit: number,
): Array<{ line: number; column: number; excerpt: string }> {
  const needle = Array.from(query.toLowerCase());
  const results: Array<{ line: number; column: number; excerpt: string }> = [];
  const rows = splitLines(text);
  for (let ln = 0; ln < rows.length && results.length < limit; ln++) {
    const chars = rows[ln].chars;
    // Lowercase per code point; chars whose lowercase expands keep their original length.
    const lower = chars.map((c) => {
      const lc = c.toLowerCase();
      return Array.from(lc).length === 1 ? lc : c;
    });
    let found = -1;
    for (let i = 0; i + needle.length <= lower.length; i++) {
      if (needle.every((n, k) => lower[i + k] === n)) {
        found = i;
        break;
      }
    }
    if (found < 0) continue;
    const start = Math.max(0, found - CTX);
    const end = Math.min(chars.length, found + needle.length + CTX);
    results.push({
      line: ln + 1,
      column: found + 1,
      excerpt: chars.slice(start, end).join(''),
    });
  }
  return results;
}
