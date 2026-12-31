import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatActivity } from "@best/contracts";
import type { ActivityGroup } from "../../../../src/chat/_lib/activity-groups";
import { activityDetails } from "../../../../src/chat/_components/activity-details";

register("./activity-view-loader.mjs", import.meta.url);
const { MessageActivity } =
  await import("../../../../src/chat/_components/message-activity.tsx");

const tool = { kind: "tool", name: "时长换算" } as const;

function renderGroup(
  status: ChatActivity["status"],
  steps: ActivityGroup["steps"],
  motion = true,
) {
  return renderToStaticMarkup(
    createElement(MessageActivity, {
      motion,
      group: {
        type: "activity-group",
        id: steps[0].id,
        label: "执行过程",
        status,
        steps,
      },
    }),
  );
}

test("a completed write displays the actual TODO statuses as a read-only list", () => {
  const html = renderGroup("completed", [{
    id: "todo",
    label: "已更新任务清单",
    activity: {
      kind: "todo-list",
      status: "completed",
      name: "更新任务清单",
      todos: [
        { content: "读取月报", status: "completed" },
        { content: "核对差异", status: "in_progress" },
        { content: "输出报告", status: "pending" },
      ],
    },
  }]);
  assert.match(html, /aria-label="任务清单"/);
  assert.match(html, /读取月报.*已完成.*核对差异.*进行中.*输出报告.*待处理/);
  assert.equal(html.match(/<button\b/g)?.length, 1);
  assert.doesNotMatch(html, /<input\b|contenteditable/i);
});

test("only success folds automatically and the group owns the only toggle", () => {
  for (const status of [
    "pending",
    "running",
    "completed",
    "denied",
    "cancelled",
    "failed",
  ] as const) {
    const html = renderGroup(status, [
      {
        id: "first-step",
        label: "已读取技能",
        activity: { ...tool, status: "completed" },
      },
      { id: "second-step", label: "步骤状态", activity: { ...tool, status } },
    ]);
    assert.match(html, new RegExp(`aria-expanded="${status !== "completed"}"`));
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    assert.equal(buttons.length, 1);
    assert.match(buttons[0], /type="button"/);
    assert.match(buttons[0], /data-activity-trigger=""/);
    assert.equal(html.match(/data-activity-step=""/g)?.length, 2);
    assert.doesNotMatch(
      html,
      /first-step|second-step|role="status"|aria-live=/,
    );
  }
});

test("terminal-only groups start closed with the last public operation", () => {
  const html = renderGroup("running", [
    { id: "one", label: "已执行终端检查", activity: {
      kind: "terminal", operation: "check", status: "completed",
    } },
    { id: "two", label: "正在执行终端测试", activity: {
      kind: "terminal", operation: "test", status: "running",
    } },
  ]);
  const trigger = html.match(/<button[^>]*>.*?<\/button>/s)?.[0] ?? "";
  assert.match(trigger, /aria-expanded="false".*正在执行终端测试/s);
  assert.match(trigger, /lucide-terminal/);
  assert.match(trigger, /data-tool-motion/);
  assert.doesNotMatch(trigger, /已执行终端检查/);
});

test("only the current activity label shimmers, leaving its icon and counts static", () => {
  const read = { id: "read", label: "读取", activity: { ...tool, name: "读取会话文件", status: "running" } } as const;
  const search = { id: "search", label: "搜索", activity: { ...tool, name: "搜索会话文件", status: "running" } } as const;
  const earlier = renderGroup("running", [read], false);
  assert.match(earlier, /lucide-file-text/);
  assert.doesNotMatch(earlier, /data-tool-motion|data-everon-spinner/);
  const current = renderGroup("running", [read, search]);
  assert.match(current, /lucide-search/);
  assert.equal(current.match(/data-tool-motion/g)?.length, 1);
  assert.match(current, /<bdi[^>]*data-tool-motion="">搜索<\/bdi> · 共 2 步/);
  assert.doesNotMatch(current, /data-everon-spinner/);
});

test("mixed results mark the failed count, reserving the alert for total failure", () => {
  const failed = {
    id: "failed",
    label: "未能读取技能",
    activity: { ...tool, status: "failed" },
  } as const;
  const mixed = renderGroup("failed", [
    failed,
    { id: "ok", label: "已读取技能", activity: { ...tool, status: "completed" } },
  ]);
  const trigger = mixed.match(/<button[^>]*>.*?<\/button>/s)?.[0] ?? "";
  assert.match(mixed, /data-problem="false"/);
  assert.match(trigger, /aria-label="执行过程，已完成 1 步，1 步失败"/);
  assert.match(trigger, /data-state="failed">1 步失败<\/span>/);
  assert.doesNotMatch(trigger, /lucide-circle-alert/);
  const allFailed = renderGroup("failed", [failed, { ...failed, id: "second" }]);
  assert.match(allFailed, /data-problem="true"/);
  assert.match(allFailed, /<button[^>]*>.*lucide-circle-alert.*2 步失败/s);
});

test("a result awaiting approval remains visible ahead of another running operation", () => {
  const html = renderGroup("pending", [
    { id: "release", label: "已收到结果，等待你确认是否发送给模型",
      activity: { ...tool, status: "running" }, awaitingApproval: true },
    { id: "active", label: "正在读取技能", activity: { ...tool, status: "running" } },
    { id: "failed", label: "未能读取技能", activity: { ...tool, status: "failed" } },
  ]);
  const trigger = html.match(/<button[^>]*>.*?<\/button>/s)?.[0] ?? "";
  assert.match(html, /data-status="pending"/);
  assert.match(trigger, /等待你确认是否发送给模型，1 步失败，1 步执行中，1 步等待中/);
  assert.match(trigger, /lucide-shield-question/);
  assert.doesNotMatch(trigger, /data-tool-motion|data-everon-spinner|lucide-loader-circle/);
});

test("consecutive public summaries preview only the last title and fold on completion", () => {
  const entry = { id: "summary", label: "思考摘要", activity: {
    kind: "reasoning-summary", status: "running", summary: "**First****Second**",
  } } as const;
  const live = renderGroup("running", [entry]);
  assert.match(live, /正在思考.*<strong>Second<\/strong>/s);
  assert.doesNotMatch(live, /First/);
  const done = renderGroup("completed", [{
    ...entry, activity: { ...entry.activity, status: "completed", durationMs: 3456 },
  }]);
  assert.match(done, /aria-expanded="false".*已思考.*3s/s);
  assert.doesNotMatch(done, /First|Second/);
});

test("distinguishes equally named tools and services without exposing invocation data", () => {
  for (const connection of ["local", "remote"] as const) {
    const step = {
      kind: "mcp",
      name: tool.name,
      connection,
      service: "时钟",
      inputCount: 0,
      resultBytes: 0,
      status: "completed",
      durationMs: 0,
      arguments: { private: "never render" },
      callId: "not a label",
    } as const;
    assert.deepEqual(activityDetails(step), {
      title: tool.name,
      source: connection === "local" ? "本地 MCP · 时钟" : "远程 MCP · 时钟",
      input: "参数 0 项",
      result: "结果 0 字节",
      duration: "0 毫秒",
      error: undefined,
    });
  }
});

test("does not infer missing counts, results or elapsed time", () => {
  const line = activityDetails({ ...tool, status: "denied" });
  assert.ok("source" in line);
  assert.equal(line.source, "工具");
  assert.equal(line.input, undefined);
  assert.equal(line.result, undefined);
  assert.equal(line.duration, undefined);
});

test("maps fixed error codes and preserves literal terminal output and public summaries in order", () => {
  const errors: Record<NonNullable<ChatActivity["error"]>, string> = {
    invalid: "参数无效",
    unavailable: "服务不可用",
    timeout: "操作超时",
    execution: "执行失败",
  };
  for (const error of Object.keys(errors) as (keyof typeof errors)[]) {
    const line = activityDetails({
      kind: "terminal",
      operation: "check",
      output: "<button>执行</button>",
      status: "failed",
      error,
      durationMs: 1234,
    });
    assert.equal(line.duration, "1.234 秒");
    assert.equal(line.error, errors[error]);
  }
  const html = renderGroup("completed", [
    {
      id: "summary",
      label: "已生成思考摘要",
      activity: {
        kind: "reasoning-summary",
        summary: "对比两个时区",
        status: "completed",
      },
    },
    {
      id: "terminal",
      label: "已执行终端检查",
      activity: {
        kind: "terminal",
        operation: "check",
        output: "<button>执行</button>",
        status: "completed",
        exitCode: 0,
        truncated: true,
        durationMs: 1234,
      },
    },
    {
      id: "mcp",
      label: "已查询个人日历",
      activity: {
        kind: "mcp",
        name: "listEvents",
        service: "个人日历",
        connection: "remote",
        status: "completed",
      },
    },
  ]);
  assert.match(
    html,
    /已生成思考摘要.*对比两个时区.*已执行终端检查.*1\.234 秒.*终端输出.*&lt;button&gt;执行&lt;\/button&gt;.*退出码 0.*输出已截断.*已查询个人日历/s,
  );
  assert.match(html, /远程 MCP · 个人日历<\/bdi> · <bdi>listEvents<\/bdi>/);
  assert.doesNotMatch(html, /<button>执行<\/button>/);
});

test("a short tool label is printed once while keeping outcome details", () => {
  const html = renderGroup("failed", [{
    id: "conversion",
    label: "未能调用工具「时长换算」",
    activity: { ...tool, status: "failed", inputCount: 2, error: "execution" },
  }]);
  assert.doesNotMatch(html, /data-activity-source/);
  assert.match(html, /未能调用工具「时长换算」/);
  assert.match(html, /参数 2 项/);
  assert.match(html, /执行失败/);
});
