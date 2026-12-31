import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  groupDuration,
  itemDuration,
  subagentTitle,
  summarizeSubagents,
  type SubagentItem,
} from "../../../../src/chat/_lib/subagent-activity";

register("./activity-view-loader.mjs", import.meta.url);
const { SubagentActivity } = await import("../../../../src/chat/_components/subagent-activity.tsx");

function render(...items: SubagentItem[]) {
  return renderToStaticMarkup(createElement(SubagentActivity, { items, active: true }));
}

const first: SubagentItem = { id: "opaque-1", title: "检查代码变更", status: "running" };
const second: SubagentItem = { id: "opaque-2", title: "核对接口兼容性", status: "pending" };

test("uses a readable first clause without breaking file names or surrogate pairs", () => {
  assert.equal(subagentTitle("  任务：请核对接口兼容性，检查旧版调用。", "审查"), "核对接口兼容性");
  assert.equal(subagentTitle("- Check src/app.ts. Include references.", "审查"), "Check src/app.ts");
  assert.equal(subagentTitle("  \n  ", "审查任务"), "审查任务");
  assert.equal(subagentTitle("🌲".repeat(50), "任务"), "🌲".repeat(41) + "…");
});

test("shows a compact single event and expands parallel stages, without rendering private IDs", () => {
  assert.equal(render(), "");
  assert.match(render(first), /aria-expanded="false".*检查代码变更.*开始工作/s);
  const active = render({ ...first, stages: ["已启动", "已读取文件"] }, second);
  assert.equal(active.match(/data-tool-motion/g)?.length, 1);
  assert.match(active, /<bdi[^>]*data-tool-motion="">1 进行中<\/bdi>/);
  assert.match(active, /aria-expanded="true"/);
  assert.equal(active.match(/data-subagent-row=/g)?.length, 2);
  assert.match(active, /检查代码变更.*已读取文件.*核对接口兼容性/s);
  assert.doesNotMatch(active, /opaque-|<dialog/);
});

test("retains failures, stops and interruptions while successful history starts collapsed", () => {
  const done = { ...first, status: "completed" as const, result: "未发现异常" };
  const settled = render(done, { ...second, status: "completed" });
  assert.match(settled, /aria-expanded="false".*2 个子智能体已完成/s);
  assert.doesNotMatch(settled, /未发现异常/);
  for (const status of ["failed", "cancelled", "interrupted", "denied"] as const) {
    const row = { ...second, status };
    assert.equal(summarizeSubagents([row]).expanded, true);
    const mixed = render(done, row);
    assert.match(mixed, /aria-expanded="true"/);
    assert.match(mixed, /data-state="completed">1 已完成<\/span> · <span data-state="/);
    assert.match(mixed, /未发现异常/);
    assert.ok(mixed.includes('data-state="' + status + '"'));
  }
});

test("does not expose restricted data, raw markup or an unavailable detail", () => {
  const hidden = render({ ...first, restricted: true, status: "failed", task: "内部任务",
    result: "秘密结果", error: "私有错误", stages: ["敏感步骤"] });
  assert.doesNotMatch(hidden, /检查代码变更|内部任务|秘密结果|私有错误|敏感步骤/);
  assert.match(hidden, /项目未授权/);
  const result = render({ ...first, status: "completed", result: "<img src=example>" }, second);
  assert.match(result, /&lt;img src=example&gt;/);
  assert.doesNotMatch(result, /<img/);
});

test("uses the parallel time span, never sums durations or starts a clock on replay", () => {
  const done = { ...first, status: "completed" as const, startedAt: 1000, finishedAt: 5000 };
  const live = { ...second, status: "running" as const, startedAt: 3000 };
  assert.equal(groupDuration([done, live], 66000), "1 分 5 秒");
  assert.equal(groupDuration([done, { ...live, status: "completed", finishedAt: 8000 }]), "7 秒");
  assert.equal(itemDuration({ ...done, duration: "950 毫秒" }), "950 毫秒");
  assert.equal(itemDuration({ ...done, finishedAt: 100 }, 63000), undefined);
  assert.equal(groupDuration([done, first], 63000), undefined);
  assert.equal(itemDuration({ ...live, status: "interrupted" }, 63000), undefined);
});
