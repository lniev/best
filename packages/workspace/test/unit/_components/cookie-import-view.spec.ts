import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("./local-workspace-loader.mjs", import.meta.url);
const { CookieImportView } = await import("../../../src/_components/cookie-import-view.tsx");

test("设计示例只展示合成资料，不提供实际的文件选择或导入操作", t => {
  t.mock.method(globalThis, "fetch", () => assert.fail("示例不应发起请求"));
  const html = renderToStaticMarkup(createElement(CookieImportView, { example: true }));
  assert.match(html, /docs\.example\.invalid/);
  assert.match(html, /模拟导入/);
  assert.doesNotMatch(html, /type="file"|从文件导入|<iframe/);
});

test("导入反馈区分等待、失败、部分成功和全部完成", () => {
  const render = (initialState: "loading" | "error" | "partial" | "done") =>
    renderToStaticMarkup(createElement(CookieImportView, { example: true, initialState }));
  assert.match(render("loading"), /data-feedback="loading"/);
  assert.match(render("error"), /role="alert"/);
  const partial = render("partial");
  assert.match(partial, /部分导入/);
  assert.match(partial, /已写入 2 个 Cookie，跳过 1 个/);
  assert.doesNotMatch(partial, /导入完成|模拟导入/);
  assert.match(render("done"), /data-feedback="success"/);
});
