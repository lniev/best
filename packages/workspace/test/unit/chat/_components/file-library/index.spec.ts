import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CloudFile } from "@best/contracts";

register("../activity-view-loader.mjs", import.meta.url);
const { FileLibraryView } = await import("../../../../../src/chat/_components/file-library/index.tsx");
const { FilePreview } = await import("../../../../../src/chat/_components/file-library/file-preview.tsx");

const time = "2026-01-01T00:00:00.000Z";
const file: CloudFile = {
  id: crypto.randomUUID(),
  name: "设计清单.txt",
  kind: "text",
  sizeBytes: 128,
  origin: "generated",
  createdAt: time,
  lastUsedAt: time,
};

test("文件库展示不会预读文件，也不显示未提供的操作", () => {
  const read = () => assert.fail("列表加载不能访问原文");
  const view = renderToStaticMarkup(createElement(FileLibraryView, { files: [file], read }));
  assert.match(view, /aria-label="预览 设计清单.txt"/);
  assert.match(view, /生成 · 文本 · 128 B/);
  assert.doesNotMatch(view, /type="checkbox"|添加到聊天|删除 设计清单|下载 设计清单/);
  const picker = renderToStaticMarkup(createElement(FileLibraryView, {
    files: [file], read, onAttach: () => assert.fail("未主动添加"),
  }));
  assert.match(picker, /aria-label="选择 设计清单.txt"/);
  assert.match(picker, /添加到聊天/);
  assert.doesNotMatch(picker, /删除 设计清单|下载 设计清单/);
});

test("内嵌预览复用外层标题和关闭操作，文本保持转义，失败时不显示旧内容", () => {
  const props = {
    file,
    attachment: { kind: "text" as const, name: file.name, text: "<img src='https://example.invalid'>" },
    loading: false,
    failed: false,
    embedded: true,
    onBack() { assert.fail(); },
    onRetry() { assert.fail(); },
  };
  const view = renderToStaticMarkup(createElement(FilePreview, props));
  assert.match(view, /&lt;img/);
  assert.doesNotMatch(view, /<img|返回文件列表|关闭预览|<header/);
  const failure = renderToStaticMarkup(createElement(FilePreview, { ...props, failed: true }));
  assert.match(failure, /重试/);
  assert.doesNotMatch(failure, /example\.invalid/);
});
