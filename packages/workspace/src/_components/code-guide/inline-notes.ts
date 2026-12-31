import { buildRows, noteQuote } from "./rows";
import type { GuideFile, GuideRow, Mode } from "./rows";

export type NoteMode = "open" | "closed" | "hidden";

/** 默认展开所有批注（无例外），folded 记录例外收起的索引；hidden 模式始终收起。 */
export function isNoteOpen(mode: NoteMode, folded: readonly number[], index: number): boolean {
  if (mode === "hidden") return false;
  if (mode === "closed") return folded.includes(index);
  return !folded.includes(index);
}

export function toggleFolded(folded: readonly number[], index: number): number[] {
  if (!folded.includes(index)) return [...folded, index].sort((a, b) => a - b);
  return folded.filter((i) => i !== index);
}

function rangeOf(note: GuideFile["notes"][number]): [number, number] {
  const start = Math.round(note.line);
  const end = typeof note.endLine === "number" ? Math.round(note.endLine) : start;
  return start <= end ? [start, end] : [end, start];
}

/**
 * 返回与 rows 等长的数组；下标 i 处为插入到第 i 行之后（批注范围末行之后）的批注索引。
 * 改前模式仅接受能逐行连续映射回未改动旧行的完整批注范围。
 */
export function mapNotes(file: GuideFile, mode: Mode, rows: GuideRow[]): number[][] {
  const out: number[][] = rows.map(() => []);
  const notes = file.notes ?? [];
  let mapped: Map<number, number> | null = null;
  if (mode === "before" && file.before) {
    mapped = new Map<number, number>();
    for (const r of buildRows(file, "diff")) {
      if (r.type === "same" && r.oldLine != null && r.newLine != null) {
        mapped.set(r.newLine, r.oldLine);
      }
    }
  }
  for (let index = 0; index < notes.length; index++) {
    const note = notes[index];
    if (!note) continue;
    const [lo, hi] = rangeOf(note);
    let at = -1;
    if (mode === "before") {
      if (!mapped) continue;
      let lastOld: number | null = null;
      let ok = true;
      for (let line = lo; line <= hi; line++) {
        const oldLine = mapped.get(line);
        if (oldLine == null || (lastOld != null && oldLine !== lastOld + 1)) {
          ok = false;
          break;
        }
        lastOld = oldLine;
      }
      if (ok && lastOld != null) at = rows.findIndex((r) => r.oldLine === lastOld);
    } else {
      const target = typeof note.endLine === "number" ? Math.round(note.endLine) : Math.round(note.line);
      at = rows.findIndex((r) => r.newLine === target);
    }
    if (at >= 0) out[at]!.push(index);
  }
  return out;
}

export function quoteNote(file: GuideFile, index: number, oldEnd?: number): string {
  const note = file.notes?.[index];
  if (!note) return "";
  const code = noteQuote(file, oldEnd != null ? "before" : "after", index, oldEnd);
  if (!code) return "";
  const detail = note.detail ? `\n补充：${note.detail}` : "";
  const out =
    `批注「${note.title}」：${note.body}${detail}\n\n` + code;
  return out.length > 6000 ? "" : out;
}
