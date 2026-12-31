import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Resource } from "../../../../../src/chat/_components/resource-space/model";

register("../../../_components/local-workspace-loader.mjs", import.meta.url);
const { ResourceCards, ResourcePreview } =
  await import("../../../../../src/chat/_components/resource-space/preview.tsx");

const item: Resource = {
  id: "image",
  name: "流程图.png",
  path: "示例项目/流程图.png",
  type: "image",
  source: "project",
  updated: 0,
  read: () => assert.fail("列表不能自动读取项目图片"),
};

for (const rows of [true, false]) {
  test(`资料${rows ? "列表" : "网格"}的打开与收藏是两个独立按钮，不直接呈现项目原图`, () => {
    const unavailable = () => assert.fail("渲染不应触发操作");
    const html = renderToStaticMarkup(
      createElement(ResourceCards, {
        items: [item],
        rows,
        open: unavailable,
        star: unavailable,
        stars: [item.id],
      }),
    );
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    assert.equal(buttons.length, 2);
    assert.match(buttons[0], /aria-label="流程图.png"/);
    assert.match(buttons[1], /aria-label="取消收藏 流程图.png"/);
    assert.match(buttons[1], /aria-pressed="true"/);
    assert.ok(html.indexOf("</button>") < html.indexOf(buttons[1]));
    assert.doesNotMatch(html, /<img\b/);
  });
}

test("站点预览只显示源文本，不加载站点、脚本或远程图片", () => {
  const html = renderToStaticMarkup(
    createElement(ResourcePreview, {
      item: { ...item, type: "site", name: "index.html" },
      value: {
        kind: "text",
        name: "index.html",
        text: '<script>void 0</script><img src="https://example.org/a">',
      },
      slide: 0,
      onSlide: () => assert.fail("未选择幻灯片"),
      quote: () => assert.fail("未选择引用"),
    }),
  );
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<(?:script|img|iframe)\b/);
});
