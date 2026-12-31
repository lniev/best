import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../../../_components/local-workspace-loader.mjs", import.meta.url);
const { ContextChips } = await import("../../../../../src/chat/_components/cloud-context/chips.tsx");

test("同名跨文件夹引用保留来源，不能通过当前项目预览；失效引用仍可移除", () => {
  const html = renderToStaticMarkup(createElement(ContextChips, {
    projectId: "web", disabled: false,
    linkedFolders: [{ id: "api", name: "后台" }],
    items: [
      { kind: "file", path: "src/index.ts" },
      { kind: "file", path: "src/index.ts", folderId: "api" },
      { kind: "file", path: "src/index.ts", folderId: "missing" },
    ],
    bridge: { review: async () => assert.fail("未点击预览时不应读取文件") },
    remove: () => assert.fail("未点击删除"),
  }));
  assert.equal(html.match(/aria-label="预览 /g)?.length, 1);
  assert.match(html, /aria-label="预览 src\/index.ts"/);
  assert.match(html, /aria-label="移除 后台: src\/index.ts"/);
  assert.match(html, /data-invalid="true".*aria-label="移除 引用已失效: src\/index.ts"/s);
});

test("附件摘要不含正文，不向图片标签写入外部网址", () => {
  const html = renderToStaticMarkup(createElement(ContextChips, {
    projectId: "preview", disabled: true,
    items: [
      { kind: "selection", path: "src/entry.ts", text: "private text", startLine: 10, endLine: 11 },
      { kind: "text", name: "page.html", text: "<script>private text</script>" },
      { kind: "image", name: "file.png", data: "https://example.invalid/file.png" },
    ],
    remove: () => assert.fail("禁用时不应移除"),
  }));
  assert.match(html, /预览 src\/entry.ts · L10–11/);
  assert.match(html, /预览 page.html/);
  assert.doesNotMatch(html, /private text|example\.invalid|<dialog\b/);
  assert.equal(html.match(/aria-label="移除 /g)?.length, 3);
});
