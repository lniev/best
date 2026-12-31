import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../../_components/local-workspace-loader.mjs", import.meta.url);
const { ImagePreview, ImageLightbox } = await import("../../../../src/chat/_components/image-preview.tsx");
const { ExecutionImageGallery } = await import("../../../../src/chat/_components/execution-image-gallery.tsx");

test("预览只接受宿主已读取的内嵌图片，不能直接打开远程或本机路径", () => {
  for (const src of ["https://example.invalid/test.png", "file:///tmp/test.png", "data:text/html,hello"]) {
    for (const element of [
      createElement(ImagePreview, { name: "附件", src }),
      createElement(ImageLightbox, { name: "原图", src, onClose() {} }),
    ]) {
      const html = renderToStaticMarkup(element);
      assert.match(html, /图片暂时无法预览/);
      assert.doesNotMatch(html, /<img|<iframe|rel="preload"/);
    }
  }
});

test("预览组图只呈现当前触发器，未打开时不预载同组的其余图片", () => {
  const group = [
    { name: "流程截图.png", src: "data:image/png;base64,AAAA" },
    { name: "同组原图.png", src: "data:image/png;base64,BBBB" },
  ];
  const html = renderToStaticMarkup(createElement(ImagePreview, { ...group[0], group }));
  assert.match(html, /aria-label="查看图片 流程截图.png"/);
  assert.doesNotMatch(html, /<dialog|同组原图|BBBB/);
});

test("执行截图按 ID 去重，离屏渲染不请求图片或提前打开灯箱", () => {
  const html = renderToStaticMarkup(createElement(ExecutionImageGallery, {
    owner: "task", ids: ["a", "a", "", "b"],
    load: () => assert.fail("不应主动读取图片"),
  }));
  assert.match(html, /已查看 2 张图像/);
  assert.equal(html.match(/role="listitem"/g)?.length, 2);
  assert.doesNotMatch(html, /<dialog|<img/);
});
