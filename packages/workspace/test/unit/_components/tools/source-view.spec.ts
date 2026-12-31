import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sourceAccept, sourceKind } from "../../../../src/_components/tools/source-kind.ts";

register("../local-workspace-loader.mjs", import.meta.url);
const { default: SourceView } = await import("../../../../src/_components/tools/source-view.tsx");

test("源文件、补丁和原有资料预览按扩展名分流，文件选择器和预览类型一致", () => {
  for (const ext of sourceAccept.split(",")) assert.ok(sourceKind("file" + ext));
  assert.equal(sourceKind("index.TSX"), "code");
  assert.equal(sourceKind("feature.DIFF"), "diff");
  assert.equal(sourceKind("feature.patch"), "diff");
  for (const name of ["log.patch.txt", "slides.md", "表格.csv", "file.svg", "ts"])
    assert.equal(sourceKind(name), undefined);
});

test("资料里的代码可查找但不能保存，补丁只供阅读且可以返回原文", () => {
  const read = (name: string, text: string) => renderToStaticMarkup(createElement(SourceView, { name, text }));
  const code = read("index.html", "<script>void 0</script>");
  assert.match(code, /查找代码/);
  assert.match(code, /只读/);
  assert.doesNotMatch(code, /<script|<iframe|aria-label="保存"/);
  const patch = read("demo.patch", "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-before\n+after\n");
  assert.match(patch, /新增 1 行，删除 1 行/);
  assert.match(patch, /查看原文/);
  assert.doesNotMatch(patch, /暂存|提交|应用补丁/);
});
