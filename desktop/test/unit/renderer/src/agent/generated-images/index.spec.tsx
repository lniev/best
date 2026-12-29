import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  GeneratedImages,
  type GeneratedImagesProps,
} from "../../../../../../src/renderer/src/agent/generated-images";
import { ImageTools } from "../../../../../../src/renderer/src/agent/generated-images/tools";

function render(overrides: Partial<GeneratedImagesProps> = {}) {
  return renderToStaticMarkup(
    <GeneratedImages
      taskId="task"
      ids={[]}
      status="running"
      load={vi.fn()}
      {...overrides}
    />,
  );
}

it.each([1, 2, 3, 4, 7])(
  "reserves %i slots for a known image request",
  (expected) => {
    const html = render({ expected, children: <p>回答正文</p> });
    expect(html).toContain('data-count="' + expected + '"');
    expect(html.match(/<canvas/g)).toHaveLength(expected);
    expect(html.indexOf("正在生成图片")).toBeLessThan(html.indexOf("回答正文"));
    expect(html.indexOf("回答正文")).toBeLessThan(html.indexOf("<figure"));
    expect(html).not.toMatch(/<time|<button|<img|进度|重播/);
    if (expected > 1) expect(html).toContain("0 / " + expected);
  },
);

it("counts unique results, including partial and unannounced batches", () => {
  const ids = ["a", "a", "", "b"];
  const partial = render({ ids, expected: 4 });
  expect(partial).toContain("2 / 4");
  expect(partial.match(/<figure/g)).toHaveLength(4);
  // Resolved IDs keep a canvas under their thumbnail until it has decoded.
  expect(partial.match(/aria-label="正在生成第 /g)).toHaveLength(2);
  expect(partial).toContain("正在生成第 3 张图片");
  expect(partial).toContain("正在生成第 4 张图片");
  const unannounced = render({ ids });
  expect(unannounced).toContain("2 张");
  expect(unannounced).not.toContain("2 /");
  expect(unannounced.match(/<figure/g)).toHaveLength(2);
});

it("shows real elapsed seconds and no invented time on legacy results", () => {
  const finished = { status: "completed", ids: ["output"] } as const;
  expect(render(finished)).not.toContain("<time");
  expect(render({ ...finished, startedAt: 1000 })).not.toContain("<time");
  const html = render({ ...finished, startedAt: 1000, finishedAt: 51896 });
  expect(html).toContain(">51s</time>");
  expect(html).toContain("已生成图片");
  expect(html).not.toContain("<canvas");
});

it.each([
  ["failed", "图片生成失败"],
  ["cancelled", "已取消图片生成"],
  ["interrupted", "图片生成已中断"],
] as const)(
  "keeps partial results when %s and offers only the available recovery action",
  (status, label) => {
    const props = { status, ids: ["output"], expected: 3 };
    const html = render({ ...props, onRetry: vi.fn() });
    expect(html).toContain(label);
    expect(html).toContain("1 / 3");
    expect(html.match(/<figure/g)).toHaveLength(1);
    expect(html).not.toMatch(/<canvas|正在生成图片/);
    expect(html).toContain("重新填写提示词");
    expect(render(props)).not.toContain("重新填写提示词");
  },
);

it("keeps an empty completed result distinct from a failed request", () => {
  const html = render({ status: "completed", onRetry: vi.fn() });
  expect(html).toContain("未收到生成的图片");
  expect(html).not.toMatch(/图片生成失败|已生成图片|<figure|<canvas/);
});

it("exposes only functional image actions and defers reading the original", () => {
  const load = vi.fn();
  const basic = { id: "output", load, zoom: vi.fn() };
  const limited = renderToStaticMarkup(<ImageTools {...basic} />);
  expect(limited).toContain('aria-label="放大"');
  expect(limited).not.toMatch(/复制图片|下载|更多/);
  const full = renderToStaticMarkup(
    <ImageTools {...basic} onAction={vi.fn()} onReference={vi.fn()} />,
  );
  for (const action of ["放大", "复制图片", "下载", "更多"])
    expect(full).toContain('aria-label="' + action + '"');
  expect(load).not.toHaveBeenCalled();
});
