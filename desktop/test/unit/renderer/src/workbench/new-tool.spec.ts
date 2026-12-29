import { expect, it } from "vitest";
import {
  rankedFiles,
  toolTarget,
} from "../../../../../src/renderer/src/workbench/new-tool";

it("routes explicit URLs and local development servers directly to the browser", () => {
  for (const [input, value] of [
    ["localhost:4311/chat", "http://localhost:4311/chat"],
    ["127.0.0.1:4310", "http://127.0.0.1:4310/"],
    ["example.com", "https://example.com/"],
    ["https://example.com/index.ts", "https://example.com/index.ts"],
  ])
    expect(toolTarget(input)).toEqual({ kind: "browser", value });
  for (const input of [
    "",
    "https://user:password@example.com/",
    "file:///tmp/code.ts",
    "javascript:alert(1)",
  ]) {
    expect(toolTarget(input)).toBeUndefined();
  }
});

it("keeps source filenames and paths local and ranks exact file paths before partial hits", () => {
  for (const value of [
    "README.md",
    "index.ts",
    "app.config.ts",
    "src/hello.tsx",
    "packages/api-client",
    "组件",
    ".env",
  ]) {
    expect(toolTarget(value)).toEqual({ kind: "file", value });
  }
  expect(toolTarget("./src/lib.ts")).toEqual({
    kind: "file",
    value: "src/lib.ts",
  });
  expect(
    rankedFiles("index.ts", [
      { kind: "directory", path: "src" },
      { kind: "file", path: "index.test.ts" },
      { kind: "file", path: "nested/index.ts" },
      { kind: "file", path: "index.ts" },
    ]),
  ).toEqual(["index.ts", "nested/index.ts", "index.test.ts"]);
});
