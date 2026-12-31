import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ActivityGroup } from "../../../../../src/renderer/src/agent/activity";
import type { ExecutionStep } from "../../../../../src/renderer/src/agent/activity-groups";

function render(states: ExecutionStep["state"][], repeated = false) {
  const steps = states.map((state, index): ExecutionStep => ({
    seq: index + 1,
    action: repeated ? "edit" : "command",
    title: repeated ? "Editing main.ts" : "test " + index,
    state,
  }));
  return renderToStaticMarkup(
    <ActivityGroup
      steps={steps}
      current={steps.findLast(step => step.state === "running")}
      status={states.includes("running") ? "running" : "completed"}
      active
      authorized
      latestCommand={steps.length}
    />,
  );
}

it("keeps the toolbar neutral and marks only the failed count for mixed command results", () => {
  const html = render(["completed", "failed", "completed", "completed", "completed", "completed", "completed"]);
  expect(html).toContain('data-problem="false"');
  expect(html).toContain('aria-label="执行过程，已完成 6 步，1 步失败，test 6"');
  expect(html).toContain('data-state="failed">1 步失败</span>');
  expect(html).toContain("lucide-terminal");
  expect(html).not.toContain("data-everon-spinner");
  expect(html).not.toContain("lucide-circle-alert");
});

it("reserves the alert for groups whose every call failed", () => {
  for (const html of [render(["failed"]), render(["failed", "failed"])]) {
    expect(html).toContain('data-problem="true"');
    expect(html).toContain("lucide-circle-alert");
  }
  expect(render(["failed", "failed"])).toContain("2 步失败");
  const stopped = render(["cancelled"]);
  expect(stopped).toContain("执行命令已取消");
  expect(stopped).toContain('data-problem="false"');
});

it("counts active, cancelled, interrupted and unknown calls separately", () => {
  const html = render(["failed", "pending", "running", "cancelled", "interrupted", undefined]);
  expect(html).toContain("1 步失败，1 步执行中，1 步等待中，1 步已取消，1 步已中断，1 步状态未知");
  expect(html.match(/data-tool-motion=""/g)).toHaveLength(1);
  expect(html).toContain("lucide-terminal");
  expect(html).not.toContain("data-everon-spinner");
  expect(html).toContain('data-problem="false"');
  expect(html).not.toContain("已完成");
});

it("counts repeated calls individually and separates the nested failure count", () => {
  const html = render(["completed", "failed", "completed", "cancelled"], true);
  expect(html).toContain('aria-label="执行过程，已完成 2 步，1 步失败，1 步已取消"');
  expect(html.match(/data-step-group="edit"/g)).toHaveLength(1);
  expect(html).toContain("已完成 2 次");
  expect(html).toContain('data-state="failed">1 次失败</span>');
  expect(html).toContain("1 次已取消");
});
