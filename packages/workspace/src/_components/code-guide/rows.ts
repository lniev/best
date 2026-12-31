import { diffArrays } from "diff";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";

export type GuideFile = CodeGuide["steps"][number]["files"][number];
export type Mode = CodeGuidePosition["mode"];
export type GuideRow = {
  text: string;
  type: "add" | "del" | "same";
  oldLine?: number;
  newLine?: number;
};
export type GuideSelection = { from: number; to: number; text: string };

const MAX_QUOTE_LENGTH = 6000;
const PROMPT = "请结合这段代码解释它的作用和设计原因。";

function splitLines(code: string): string[] {
  if (!code) return [];
  let text = code.replace(/\r\n?/g, "\n");
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return text.split("\n");
}

export function buildRows(file: GuideFile, mode: Mode): GuideRow[] {
  const newLines = splitLines(file.code);
  const before = file.before;
  if (!before || mode === "after") {
    return newLines.map((text, i) => ({
      text,
      type: "same" as const,
      newLine: file.startLine + i,
    }));
  }
  const oldLines = splitLines(before.code);
  if (mode !== "diff") {
    return oldLines.map((text, i) => ({
      text,
      type: "same" as const,
      oldLine: before.startLine + i,
    }));
  }
  const changes = diffArrays(oldLines, newLines, { maxEditLength: 1500, timeout: 60 });
  if (!changes) {
    return [
      ...oldLines.map((text, i) => ({ text, type: "del" as const, oldLine: before.startLine + i })),
      ...newLines.map((text, i) => ({ text, type: "add" as const, newLine: file.startLine + i })),
    ];
  }
  const rows: GuideRow[] = [];
  let oi = 0;
  let ni = 0;
  for (const change of changes) {
    for (const line of change.value) {
      if (change.added) rows.push({ text: line, type: "add", newLine: file.startLine + ni++ });
      else if (change.removed)
        rows.push({ text: line, type: "del", oldLine: before.startLine + oi++ });
      else
        rows.push({
          text: line,
          type: "same",
          oldLine: before.startLine + oi++,
          newLine: file.startLine + ni++,
        });
    }
  }
  return rows;
}

export function noteAt(file: GuideFile, row: GuideRow): number | null {
  if (row.newLine == null) return null;
  const notes = file.notes ?? [];
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i];
    if (!n) continue;
    const end = typeof n.endLine === "number" ? n.endLine : n.line;
    if (row.newLine >= n.line && row.newLine <= end) return i;
  }
  return null;
}

function fenceFor(code: string): string {
  let maxRun = 0;
  for (const m of code.matchAll(/`+/g)) maxRun = Math.max(maxRun, m[0].length);
  return "`".repeat(Math.max(3, maxRun + 1));
}

function compose(header: string, code: string): string {
  const fence = fenceFor(code);
  const out = `${header}\n\n${fence}\n${code}\n${fence}\n\n${PROMPT}`;
  return out.length > MAX_QUOTE_LENGTH ? "" : out;
}

function rangeLabel(start: number, end: number): string {
  return end > start ? `L${start}–${end}` : `L${start}`;
}

function sideRange(rows: GuideRow[], key: "oldLine" | "newLine"): string | null {
  const lines = rows.map((r) => r[key]).filter((v): v is number => v != null);
  return lines.length === 0 ? null : rangeLabel(lines[0]!, lines[lines.length - 1]!);
}

function selectionQuote(file: GuideFile, mode: Mode, rows: GuideRow[], s: GuideSelection): string {
  const { from, to, text } = s;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return "";
  const doc = rows.map((r) => r.text).join("\n");
  if (from < 0 || from >= to || to > doc.length) return "";
  if (text !== doc.slice(from, to) || text.trim() === "") return "";
  const first = doc.slice(0, from).split("\n").length - 1;
  const hit = rows.slice(first, doc.slice(0, to - 1).split("\n").length);
  const parts = [file.path];
  let code = text;
  if (hit.some((r) => r.type !== "same")) {
    parts.push("对比");
    const selectedLines = text.split("\n");
    code = selectedLines
      .map((part, i) => {
        const row = hit[i];
        if (!row) return part;
        return (row.type === "add" ? "+" : row.type === "del" ? "-" : " ") + part;
      })
      .join("\n");
  }
  const oldLabel = sideRange(hit, "oldLine");
  const newLabel = sideRange(hit, "newLine");
  if (oldLabel) parts.push(`改前 ${oldLabel}`);
  if (newLabel) parts.push(file.before ? `改后 ${newLabel}` : `源码 ${newLabel}`);
  if (!oldLabel && !newLabel) parts.push(mode === "before" ? "改前" : "源码");
  return compose(parts.join(" · "), code);
}

export function noteQuote(
  file: GuideFile,
  mode: Mode,
  note: number,
  oldEnd?: number,
): string {
  const n = file.notes?.[note];
  if (!n) return "";
  if (mode === "before" && oldEnd != null) {
    if (!file.before || !Number.isInteger(oldEnd)) return "";
    const lines = splitLines(file.before.code);
    const start = Math.round(n.line);
    const endAbs = typeof n.endLine === "number" ? Math.round(n.endLine) : start;
    const lo = Math.min(start, endAbs);
    const hi = Math.max(start, endAbs);
    const a = oldEnd - (hi - lo) - file.before.startLine;
    const b = oldEnd - file.before.startLine;
    if (a < 0 || b < a || b > lines.length - 1) return "";
    const code = lines.slice(a, b + 1).join("\n");
    if (code.trim() === "") return "";
    return compose(
      `${file.path} · 改前 ${rangeLabel(b + file.before.startLine - (hi - lo), b + file.before.startLine)} · 批注 #${note + 1}`,
      code,
    );
  }
  if (mode === "before") return "";
  const lines = splitLines(file.code);
  const start = Math.round(n.line);
  const endAbs = typeof n.endLine === "number" ? Math.round(n.endLine) : start;
  const lo = Math.min(start, endAbs);
  const hi = Math.max(start, endAbs);
  const a = lo - file.startLine;
  const b = hi - file.startLine;
  if (a < 0 || b < a || b > lines.length - 1) return "";
  const code = lines.slice(a, b + 1).join("\n");
  if (code.trim() === "") return "";
  return compose(
    `${file.path} · ${file.before ? "改后" : "源码"} ${rangeLabel(lo, hi)} · 批注 #${note + 1}`,
    code,
  );
}

export function buildQuote(
  file: GuideFile,
  mode: Mode,
  note: number,
  selection?: GuideSelection,
  projected?: GuideRow[],
): string {
  if (selection) return selectionQuote(file, mode, projected ?? buildRows(file, mode), selection);
  if (mode === "before" || !Number.isInteger(note) || note < 0) return "";
  return noteQuote(file, mode, note);
}
