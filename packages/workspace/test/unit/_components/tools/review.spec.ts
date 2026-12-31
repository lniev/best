import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../local-workspace-loader.mjs", import.meta.url);
const { FileTreeView, Patch, parseDiff } =
  await import("../../../../src/_components/tools/review.tsx");

function render(patch: string, split = false) {
  return renderToStaticMarkup(createElement(Patch, { patch, split, showCounts: true }));
}

const patch = [
  "--- a/view.ts",
  "+++ b/view.ts",
  "@@ -1,3 +1,4 @@",
  " a",
  "-old",
  "+first",
  "+second",
  " b",
  "\\ No newline at end of file",
  "",
].join("\n");

test("the file tree renders controls without requesting a folder during render or when inactive", () => {
  const html = renderToStaticMarkup(
    createElement(FileTreeView, {
      title: "项目",
      active: false,
      load: async () => assert.fail("unexpected folder request"),
      onOpen: () => assert.fail("unexpected open"),
      onRefresh: () => assert.fail("unexpected refresh"),
    }),
  );
  assert.match(html, /role="tree" aria-label="项目文件"/);
  assert.equal(html.match(/<button[^>]*disabled=""/g)?.length, 2);
  assert.doesNotMatch(html, /正在读取|role="treeitem"/);
});

test("diff line counts and context alignment survive a split change with an unmatched row", () => {
  const result = parseDiff(patch);
  assert.equal(result?.additions, 2);
  assert.equal(result?.deletions, 1);
  const unified = render(patch);
  const split = render(patch, true);
  assert.match(unified, /新增 2 行，删除 1 行/);
  assert.match(unified, /行末无换行/);
  assert.equal(unified.match(/data-mark=/g)?.length, 5);
  assert.equal(split.match(/data-mark=/g)?.length, 7);
  assert.match(split, /修改前.*修改后.*old.*first.*second.*<code>b.*<code>b/s);
});

test("a multi-file upload stays text only and does not masquerade as one file's counts", () => {
  const second = "--- a/new\n+++ b/new\n@@ -1 +1 @@\n-<script>\n+<img onerror=alert(1)>\u202e\n";
  assert.equal(parseDiff(patch + second), null);
  const html = render(patch + second);
  assert.match(html, /b\/view\.ts.*b\/new/s);
  assert.match(html, /&lt;img onerror=alert\(1\)&gt;\\u202e/);
  assert.doesNotMatch(html, /<img|<script|\u202e/);
  const fallback = render("<svg onload=alert(1)>\u202e");
  assert.match(fallback, /<pre.*&lt;svg onload=alert\(1\)&gt;\\u202e/s);
  assert.match(render(""), /当前没有可显示的文本差异/);
});

test("large changes defer further lines and count the full hunk", () => {
  const added = Array.from({ length: 402 }, (_, i) => "+" + i).join("\n");
  const html = render("--- a/test\n+++ b/test\n@@ -0,0 +1,402 @@\n" + added);
  assert.match(html, /新增 402 行/);
  assert.equal(html.match(/data-mark="\+"/g)?.length, 400);
  assert.match(html, /继续显示 · 还有 2 行/);
});
