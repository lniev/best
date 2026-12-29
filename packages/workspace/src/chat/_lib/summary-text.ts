import { parseMarkdownIntoBlocks } from "streamdown";

export function escapeSummaryControls(text: string) {
  return text.replace(
    /\p{Bidi_Control}/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16),
  );
}

// Old records sometimes joined two independently bolded titles with no
// newline. Split only runs made entirely of titles, including a growing tail.
function titleRun(line: string, tail: boolean) {
  const title = line.trim();
  if (!title.startsWith("**")) return;
  const pieces = title.slice(2).split("****");
  let last = pieces.pop()!;
  const pending = tail && !last && pieces.length > 0;
  if (pending) last = pieces.pop()!;
  if (!tail && !last.endsWith("**")) return;
  const plain = (part: string) =>
    part.length > 0 && part.trim() === part && !part.includes("*");
  if (!pieces.every(plain) || !plain(last.replace(/\*{1,3}$/, ""))) return;
  return [
    ...pieces.map((piece) => "**" + piece + "**"),
    "**" + last + (pending ? "****" : ""),
  ];
}

function separateTitles(block: string) {
  // Let the Markdown lexer own lists, indented/fenced code, blockquotes,
  // links and multiline inline syntax. Four stars alone are a thematic break.
  if (
    !block.includes("**") ||
    /[`\\[\]<>|]|^(?:\t| {4}| {0,3}(?:~~~|#|[-+*] +|\d+[.)] +|[-=]+ *$))/m.test(
      block,
    )
  )
    return [block];
  const lines = block.split("\n");
  const runs = lines.map((line, i) => titleRun(line, i === lines.length - 1));
  const result: string[] = [];
  let start = 0;
  for (const [i, titles] of runs.entries()) {
    if (!titles || (titles.length === 1 && !runs[i - 1] && !runs[i + 1]))
      continue;
    if (i > start) result.push(lines.slice(start, i).join("\n"));
    result.push(...titles);
    start = i + 1;
  }
  if (start < lines.length) result.push(lines.slice(start).join("\n"));
  return result;
}

export function summaryParagraphs(text: string): string[] {
  if (!text.trim()) return [];
  if (!/[\r\n]|\*{4}/.test(text)) return [escapeSummaryControls(text)];
  return parseMarkdownIntoBlocks(escapeSummaryControls(text)).flatMap((raw) => {
    const block = raw.replace(/^\n+|\n+$/g, "");
    return block.trim() ? separateTitles(block) : [];
  });
}

// Streamdown completes **word and **word*. Defer the marker-only boundaries
// until their first character arrives, without changing the stored summary.
export function summaryMarkdownText(text: string, streaming: boolean) {
  const paragraphs = summaryParagraphs(text);
  const tail = paragraphs.at(-1);
  if (
    streaming &&
    tail &&
    !/^(?: {0,3}(?:```|~~~)| {4}|\t)|[`\\]|(?:^|\n) {0,3}(?:\*[ \t]*){3,}$/.test(
      tail,
    )
  ) {
    paragraphs[paragraphs.length - 1] = tail
      .replace(/^(\*\*[^*\n]+)\*{3,4}$/, "$1**")
      .replace(/(^|\s)\*{1,2} *$/, "$1");
  }
  return paragraphs.join("\n\n");
}
