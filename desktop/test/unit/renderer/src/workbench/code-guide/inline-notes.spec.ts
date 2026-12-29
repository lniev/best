import { describe, expect, it } from "vitest";
import type { GuideFile } from "../../../../../../src/renderer/src/workbench/code-guide/rows";
import { buildRows } from "../../../../../../src/renderer/src/workbench/code-guide/rows";
import {
  isNoteOpen,
  mapNotes,
  quoteNote,
  toggleFolded,
} from "../../../../../../src/renderer/src/workbench/code-guide/inline-notes";

const base = (): GuideFile => ({
  path: "src/tool.ts",
  startLine: 71,
  code: "a\nhello\nworld\nc",
  before: { startLine: 21, code: "a\nb\nc", source: "git" },
  notes: [
    { line: 72, endLine: 73, title: "说明", body: "文字", detail: "细节" },
    { line: 73, title: "重叠", body: "重叠文字" },
  ],
});

describe("code-guide inline notes", () => {
  it("批注只在范围末行插入一次，重叠保留多个", () => {
    const file = base();
    const rows = buildRows(file, "after");
    const map = mapNotes(file, "after", rows);
    expect(map).toHaveLength(rows.length);
    expect(map).toEqual([[], [], [0, 1], []]);
  });

  it("after 模式在多行批注范围最后一行后插入，展开折叠例外生效", () => {
    const file = base();
    const map = mapNotes(file, "after", buildRows(file, "after"));
    expect(map).toHaveLength(4);
    expect(map[2]).toEqual([0, 1]);
    expect(isNoteOpen("open", [], 0)).toBe(true);
    expect(isNoteOpen("open", [0], 0)).toBe(false);
    expect(isNoteOpen("closed", [], 0)).toBe(false);
    expect(isNoteOpen("closed", [1], 1)).toBe(true);
    expect(isNoteOpen("hidden", [0], 0)).toBe(false);
  });

  it("diff 模式起始行号映射正确，折叠切换追加或移除", () => {
    const file: GuideFile = {
      ...base(),
      code: "a\nHello\nc",
      notes: [{ line: 72, title: "标题", body: "正文" }],
    };
    const rows = buildRows(file, "diff");
    const map = mapNotes(file, "diff", rows);
    expect(map).toHaveLength(4);
    expect(map).toEqual([[], [], [0], []]);
    expect(toggleFolded([], 1)).toEqual([1]);
    expect(toggleFolded([1, 2], 1)).toEqual([2]);
    expect(toggleFolded([1, 2], 3)).toEqual([1, 2, 3]);
  });

  it("before 模式只映射完整连续未改动旧行，跨删除行不映射", () => {
    const file: GuideFile = {
      ...base(),
      code: "a\nhello\nworld\nc",
      before: { startLine: 21, code: "a\nb\nworld\nc", source: "git" },
      notes: [{ line: 72, endLine: 73, title: "说明", body: "文字" }],
    };
    const map = mapNotes(file, "before", buildRows(file, "before"));
    expect(map).toEqual([[], [], [], []]);
    const rows = buildRows(file, "diff");
    const diffMap = mapNotes(file, "diff", rows);
    const idx = rows.findIndex((r) => r.type === "same" && r.newLine === 73);
    expect(diffMap[idx]).toEqual([0]);
  });

  it("新增文件或仅 diff 后也可映射批注", () => {
    const file: GuideFile = {
      ...base(),
      before: { startLine: 1, code: "", source: "turn" },
      startLine: 1,
      code: "x\ny\nz",
      notes: [{ line: 2, endLine: 3, title: "说明", body: "文字" }],
    };
    const rows = buildRows(file, "diff");
    expect(rows.every((r) => r.type === "add")).toBe(true);
    expect(mapNotes(file, "diff", rows)).toEqual([[], [], [0]]);
    expect(mapNotes(file, "before", rows)).toEqual([[], [], []]);
  });

  it("before 模式新旧起始行不同，CRLF 下映射未改动旧行并排除跨删行范围", () => {
    const file: GuideFile = {
      path: "src/tool.ts",
      startLine: 71,
      code: "a\r\nb\r\nc",
      before: { startLine: 21, code: "a\r\nx\r\nb\r\nc", source: "git" },
      notes: [
        { line: 71, endLine: 72, title: "跨删行", body: "不可映射" },
        { line: 72, endLine: 73, title: "末行", body: "可映射" },
      ],
    };
    const beforeRows = buildRows(file, "before");
    expect(beforeRows).toHaveLength(4);
    expect(mapNotes(file, "before", beforeRows)).toEqual([[], [], [], [1]]);
    const diffRows = buildRows(file, "diff");
    const diffMap = mapNotes(file, "diff", diffRows);
    const lastSame = diffRows.findIndex((r) => r.type === "same" && r.newLine === 73);
    expect(diffMap[lastSame]).toEqual([1]);
  });

  it("超长文本拒绝引用，quoteNote 包含标题正文路径代码行号", () => {
    const file = base();
    const quote = quoteNote(file, 0);
    expect(quote).toContain("说明");
    expect(quote).toContain("文字");
    expect(quote).toContain("src/tool.ts");
    expect(quote).toContain("hello\nworld");
    expect(quote).toContain("72");
    const tooLong: GuideFile = {
      ...file,
      code: "x".repeat(7000),
      notes: [{ line: 71, title: "长", body: "长" }],
    };
    expect(quoteNote(tooLong, 0)).toBe("");
    expect(quoteNote(file, -1)).toBe("");
  });

  it("before 模式新旧行错位时，quoteNote 传入旧末行号引用旧版本代码", () => {
    const file: GuideFile = {
      path: "src/tool.ts",
      startLine: 71,
      code: "a\nhello\nworld\nc",
      before: { startLine: 21, code: "a\nb\nworld\nc", source: "git" },
      notes: [{ line: 72, endLine: 73, title: "说明", body: "文字" }],
    };
    const quote = quoteNote(file, 0, 23);
    expect(quote).toContain("改前 L22–23");
    expect(quote).toContain("b\nworld");
    expect(quote).toContain("说明");
    expect(quote).toContain("文字");
    expect(quote).not.toContain("改后");
  });
});
