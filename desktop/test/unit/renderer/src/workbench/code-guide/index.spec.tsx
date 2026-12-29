import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { codeGuideSchema, type CodeGuide } from "@best/contracts";
import { CodeGuideReader } from "../../../../../../src/renderer/src/workbench/code-guide";

const file = {
  path: "src/checkout.ts",
  startLine: 1,
  code: "const pending = true",
  notes: [{ line: 1, title: "提交中", body: "请求还未结束。" }],
};
const guide = codeGuideSchema.parse({
  id: "11111111-1111-4111-8111-111111111111",
  title: "提交订单",
  steps: [
    { title: "开始", summary: "发起请求时锁住按钮。", files: [file] },
    { title: "结束", summary: "收到结果后解锁。", files: [file] },
  ],
});

function render(value: CodeGuide) {
  return renderToStaticMarkup(
    <CodeGuideReader
      guide={value}
      active
      position={{ step: 0, file: 0, note: 0, mode: "diff" }}
      onPosition={vi.fn()}
      onQuote={vi.fn()}
    />,
  );
}

it("shows the guide summary before the steps and counts each referenced file once", () => {
  const summary = "避免网络慢时重复下单。";
  const html = render({ ...guide, summary });
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain("2 个步骤 · 1 个文件");
  expect(html).toContain(summary);
  expect(html.indexOf(summary)).toBeLessThan(html.indexOf("发起请求时锁住按钮。"));
});

it("reuses only existing explanations for legacy and local automatic guides", () => {
  const legacy = render({ ...guide, automatic: true });
  for (const step of guide.steps) {
    expect(legacy.split(step.summary)).toHaveLength(2);
    expect(legacy.indexOf(step.summary)).toBeLessThan(legacy.indexOf("实现步骤"));
  }
  const architecture = {
    summary: "下单入口与请求结果共用一处按钮状态。",
    edges: [{ from: 1, to: 2, label: "请求", file: 1, note: 1, verified: true }],
    flows: [{ title: "下单", steps: [1, 2] }],
  };
  const html = render({ ...guide, architecture });
  expect(html).toContain(architecture.summary);
  expect(html).not.toContain(guide.steps[1].summary);
});
