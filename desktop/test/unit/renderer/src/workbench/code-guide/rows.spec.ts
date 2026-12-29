import { describe, expect, it } from "vitest";
import {
  buildQuote,
  buildRows,
  noteAt,
  type GuideFile,
  type GuideRow,
} from "../../../../../../src/renderer/src/workbench/code-guide/rows";

const base: GuideFile = {
  path: "src/tool.ts",
  startLine: 71,
  code: "a\nhello\nc",
  before: { startLine: 21, code: "a\nb\nc", source: "git" },
  notes: [{ line: 72, endLine: 73, title: "说明", body: "文字" }],
};
const doc = (rows: GuideRow[]) => rows.map((r) => r.text).join("\n");

describe("code-guide rows", () => {
  it("diff 保留真实行号与增删", () => {
    const rows = buildRows(base, "diff");
    expect(rows).toEqual([
      { text: "a", type: "same", oldLine: 21, newLine: 71 },
      { text: "b", type: "del", oldLine: 22 },
      { text: "hello", type: "add", newLine: 72 },
      { text: "c", type: "same", oldLine: 23, newLine: 73 },
    ]);
    expect(noteAt(base, rows[1]!)).toBeNull();
    expect(noteAt(base, rows[3]!)).toBe(0);
  });

  it("after/before 模式只保留各自源行", () => {
    const after = buildRows(base, "after");
    expect(after.map((r) => r.newLine)).toEqual([71, 72, 73]);
    expect(after.every((r) => r.type === "same" && r.oldLine === undefined)).toBe(true);
    const before = buildRows(base, "before");
    expect(before.map((r) => r.oldLine)).toEqual([21, 22, 23]);
    expect(before.every((r) => r.type === "same" && r.newLine === undefined)).toBe(true);
  });

  it("CRLF、空行与末尾换行不影响行号", () => {
    const file: GuideFile = { path: "x.ts", startLine: 5, code: "a\r\n\r\nb\n", notes: [] };
    expect(buildRows(file, "diff")).toEqual([
      { text: "a", type: "same", newLine: 5 },
      { text: "", type: "same", newLine: 6 },
      { text: "b", type: "same", newLine: 7 },
    ]);
  });

  it("无 before 时按新行输出，新增文件仅含 add 行", () => {
    const fresh = { ...base, before: undefined };
    expect(
      buildRows(fresh, "diff").every((r) => r.type === "same" && r.oldLine === undefined),
    ).toBe(true);
    const added: GuideFile = { ...base, before: { startLine: 1, code: "", source: "turn" } };
    expect(buildRows(added, "diff").every((r) => r.type === "add" && r.oldLine === undefined)).toBe(
      true,
    );
  });

  it("选区引用保留选中文本与范围内行号", () => {
    const rows = buildRows(base, "diff");
    const from = doc(rows).indexOf("ell");
    const quote = buildQuote(base, "diff", 0, { from, to: from + 3, text: "ell" });
    expect(quote).toContain("src/tool.ts");
    expect(quote).toContain("改后 L72");
    expect(quote).toContain("ell");
    expect(quote).not.toContain("hel");
  });

  it("跨增删选区保留新旧行号", () => {
    const rows = buildRows(base, "diff");
    const text = "b\nhello";
    const quote = buildQuote(base, "diff", 0, {
      from: doc(rows).indexOf("b\nhello"),
      to: doc(rows).indexOf("b\nhello") + text.length,
      text,
    });
    expect(quote).toContain("改前 L22");
    expect(quote).toContain("改后 L72");
    expect(quote).toContain("-b");
    expect(quote).toContain("+hello");
  });

  it("无选区时引用批注，超长或文本不匹配均拒绝", () => {
    const quote = buildQuote(base, "after", 0);
    expect(quote).toContain("src/tool.ts");
    expect(quote).toContain("72");
    expect(quote).toContain("hello");
    expect(buildQuote(base, "diff", 0, { from: 0, to: 100, text: "a".repeat(100) })).toBe("");
    const rows = buildRows(base, "diff");
    const bad = buildQuote(base, "diff", 0, { from: 0, to: 1, text: "z" });
    expect(bad).toBe("");
    expect(doc(rows).slice(0, 1)).toBe("a");
    const oversize: GuideFile = {
      ...base,
      startLine: 71,
      code: "x".repeat(6000),
      notes: [{ line: 71, title: "限制", body: "超长" }],
    };
    expect(buildQuote(oversize, "after", 0)).toBe("");
  });

  it("代码含连续反引号时围栏至少四个且末尾分离", () => {
    const file: GuideFile = {
      path: "src/fence.ts",
      startLine: 1,
      code: "const s = ```a```",
      notes: [],
    };
    const quote = buildQuote(file, "after", 0, { from: 0, to: file.code.length, text: file.code });
    const lines = quote.split("\n");
    const codeIndex = lines.indexOf(file.code);
    expect(codeIndex).toBeGreaterThan(0);
    const open = lines[codeIndex - 1]!;
    expect(open).toMatch(/^`{4,}$/);
    expect(lines[codeIndex + 1]).toBe(open);
    expect(lines.slice(codeIndex + 2)).toEqual(["", "请结合这段代码解释它的作用和设计原因。"]);
  });

  it("跨 CRLF 选区的空行与末尾换行行号不落到下一行", () => {
    const file: GuideFile = { path: "src/crlf.ts", startLine: 5, code: "a\r\n\r\nb\n", notes: [] };
    const text = doc(buildRows(file, "after"));
    expect(text).toBe("a\n\nb");
    const quote = (from: number, to: number) =>
      buildQuote(file, "after", 0, { from, to, text: text.slice(from, to) });
    expect(quote(0, 2).split("\n")[0]).toBe("src/crlf.ts · 源码 L5");
    expect(quote(2, 3)).toBe("");
    expect(quote(2, 4).split("\n")[0]).toBe("src/crlf.ts · 源码 L6–7");
    expect(quote(0, 4)).toContain("a\n\nb");
  });
});
