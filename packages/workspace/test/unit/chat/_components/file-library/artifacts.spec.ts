import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../activity-view-loader.mjs", import.meta.url);
const { GeneratedFileList } = await import("../../../../../src/chat/_components/file-library/generated-files.tsx");
const { FileShortcut } = await import("../../../../../src/chat/_components/quick-link.tsx");
const { HtmlPreview } = await import("../../../../../src/chat/_components/html-preview.tsx");
const unexpected = () => assert.fail("渲染时不应触发文件操作");

test("文件快捷入口在正文中紧凑，独占一行才展示文件详情，路径不会变成网页地址", () => {
  const props = {
    href: "./docs/a.pdf", info: { kind: "document" as const, path: "docs/a.pdf", pages: 3, bytes: 2048 },
    onOpen: unexpected,
  };
  const inline = renderToStaticMarkup(createElement(FileShortcut, props));
  const card = renderToStaticMarkup(createElement(FileShortcut, { ...props, standalone: true }));
  assert.match(inline, /data-inline-file="true"/);
  assert.doesNotMatch(inline, /<small>|href=/);
  assert.match(card, /<small>PDF · 3 页 · 2.0 KB<\/small>/);
  assert.doesNotMatch(card, /data-inline-file|href=/);
});

test("生成文件只展示当前宿主提供的操作，不自动读取或下载", () => {
  const files = [{ id: crypto.randomUUID(), kind: "text" as const, name: "结果.md", sizeBytes: 11 }];
  const view = renderToStaticMarkup(createElement(GeneratedFileList, { files, onPreview: unexpected }));
  assert.match(view, /aria-label="预览 结果.md"/);
  assert.doesNotMatch(view, /下载|加入当前草稿|href=/);
});

test("HTML 文档和本机预览共用外框，脚本能力仅保留给桌面独立预览源", () => {
  const name = "result.html";
  const cloud = renderToStaticMarkup(createElement(HtmlPreview, { name, source: { kind: "document", srcDoc: "<details>内容</details>" } }));
  const local = renderToStaticMarkup(createElement(HtmlPreview, { name, source: { kind: "project", url: "https://best-preview.invalid/example/0" } }));
  assert.match(cloud, /sandbox=""/);
  assert.match(cloud, /srcDoc="&lt;details&gt;/i);
  assert.doesNotMatch(cloud, /allow-scripts/);
  assert.match(local, /sandbox="allow-scripts"/);
  for (const frame of [local, cloud]) {
    assert.doesNotMatch(frame, /allow-same-origin|allow-popups|allow-forms/);
    assert.match(frame, /no-referrer/);
    assert.match(frame, /重置 result.html 预览/);
  }
});
