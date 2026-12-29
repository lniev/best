import { expect, it } from "vitest";
import {
  filePosition,
  numberLines,
  pageSize,
} from "../../../../../src/renderer/src/review/file-position";

const file = { kind: "file", path: "src/main.ts" } as const;

it("finds a code location after the first page and clamps stale line and column coordinates", () => {
  const source = "one\r\n".repeat(pageSize) + "abc\r\nlast";
  const lines = numberLines(source);
  const hit = filePosition(source, lines, {
    ...file,
    line: pageSize + 1,
    column: 2,
  })!;
  expect(hit.page).toBe(1);
  expect(source.slice(hit.from, hit.to)).toBe("abc");
  expect(source[hit.anchor]).toBe("b");
  expect(
    filePosition(source, lines, { ...file, line: 9999, column: 50 }),
  ).toMatchObject({ line: pageSize + 2, column: 5, anchor: source.length });
});

it("does not count a BOM, split a surrogate pair, or invent a line for an empty document", () => {
  const source = "\uFEFF📎 notes\n";
  const lines = numberLines(source);
  expect(
    filePosition(source, lines, { ...file, line: 1, column: 2 }),
  ).toMatchObject({ anchor: 1, column: 1 });
  expect(filePosition(source, lines, file)).toBeUndefined();
  expect(
    filePosition("", numberLines(""), { ...file, line: 1 }),
  ).toBeUndefined();
});
