import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categorize,
  parseTable,
  slides,
  matchesRule,
} from "../../../../../src/chat/_components/resource-space/model";
import { createProjectSource } from "../../../../../src/chat/_components/resource-space/projects";

test("parseTable 解析带引号与转义的 CSV，slides 按 --- 拆分", () => {
  const csv = 'name,note\r\n"甲,乙","说 ""你好""\r\n换行"\r\n"丙","尾"';
  const rows = parseTable(csv, ",");
  assert.deepEqual(rows, [
    ["name", "note"],
    ["甲,乙", '说 "你好"\r\n换行'],
    ["丙", "尾"],
  ]);
  const deck = slides("# 第一页\n内容A\n---\n# 第二页\n内容B\n---\n# 第三页");
  assert.deepEqual(deck, ["# 第一页\n内容A", "# 第二页\n内容B", "# 第三页"]);
});

test("categorize 按文件名分类为演示文稿或会议纪要", () => {
  assert.equal(categorize("demo.slides.md"), "deck");
  assert.equal(categorize("周会纪要.md"), "meeting");
});

test("createProjectSource 仅列出已授权项目资源并支持规则匹配", async () => {
  const calls: string[] = [];
  const source = createProjectSource(
    [
      {
        id: "p",
        name: "Best",
        authorized: true,
        favorite: false,
        lastOpenedAt: 0,
        kind: "folder",
      },
      {
        id: "q",
        name: "No",
        authorized: false,
        favorite: false,
        lastOpenedAt: 0,
        kind: "folder",
      },
    ],
    {
      async chatLink() {
        throw new Error("不应调用 chatLink");
      },
      async review(request) {
        if (request.op === "tree") {
          calls.push(`tree:${request.projectId}:${request.path}`);
          if (request.path === "") {
            return {
              op: "tree" as const,
              entries: [
                { name: "README.md", kind: "file" as const },
                { name: "docs", kind: "directory" as const },
                { name: "src", kind: "directory" as const },
              ],
              truncated: false,
            };
          }
          if (request.path === "docs") {
            return {
              op: "tree" as const,
              entries: [
                { name: "metrics.csv", kind: "file" as const },
                { name: ".hidden.md", kind: "file" as const },
              ],
              truncated: false,
            };
          }
          return { op: "tree" as const, entries: [], truncated: false };
        }
        if (request.op === "file") {
          calls.push(`file:${request.projectId}:${request.path}`);
          return { op: "file" as const, content: "x,y" };
        }
        throw new Error("未知请求");
      },
    },
  );
  const controller = new AbortController();
  const resources = await source.list(controller.signal);
  assert.deepEqual(resources.map((r) => r.path).sort(), [
    "Best/README.md",
    "Best/docs/metrics.csv",
  ]);
  assert.ok(
    calls.every((c) => c.startsWith("tree:p:")),
    "不应读取未授权项目 q 或文件内容",
  );
  assert.ok(
    !calls.some((c) => c.includes("/src") || c.includes(":src")),
    "不应遍历 src",
  );
  const metrics = resources.find((r) => r.path === "Best/docs/metrics.csv");
  assert.ok(metrics);
  assert.equal(
    matchesRule(metrics, {
      id: "r",
      name: "指标",
      source: "project",
      keywords: "test，metrics",
      type: "sheet",
    }),
    true,
  );
  assert.equal(
    matchesRule(metrics, {
      id: "r",
      name: "指标",
      source: "local",
      keywords: "test，metrics",
      type: "sheet",
    }),
    false,
  );
  assert.deepEqual(await metrics.read(controller.signal), {
    kind: "text",
    name: "metrics.csv",
    text: "x,y",
  });
  assert.ok(calls.includes("file:p:docs/metrics.csv"));
  controller.abort();
  await assert.rejects(source.list(controller.signal));
});
