import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import { ApprovalQueue } from "../../../../../src/main/permissions/approval";
import { hasReplyActions, TaskTurn } from "../../../../../src/renderer/src/agent/transcript";

const turn: LocalTask = {
  id: "current-task",
  agentId: "codex",
  projectId: "project",
  conversationId: "thread",
  createdAt: 1,
  modelId: "parent",
  prompt: "主问题",
  status: "running",
  changes: [],
  events: [
    { seq: 1, kind: "answer", text: "开始检查" },
    {
      seq: 2, kind: "progress", text: "内部阶段参数",
      activity: {
        id: "tool1", action: "tool", state: "running",
        subagent: { key: "opaque-child-key", name: "audit_changes", task: "核对变更", stage: "spawn" },
      },
    },
    { seq: 3, kind: "answer", text: "汇总发现" },
  ],
};

function render(task: LocalTask, side = false, authorized = true, latest = true) {
  return renderToStaticMarkup(
    <TaskTurn
      task={task}
      latest={latest}
      agentName="Codex"
      modelName="parent"
      busy={false}
      disabled={false}
      authorized={authorized}
      send={vi.fn()}
      onPreview={vi.fn()}
      onFork={vi.fn()}
      onQuote={side ? vi.fn() : undefined}
      handoff={side ? undefined : vi.fn()}
    />,
  );
}

it.each([false, true])("shows one preview-only change for command edits (side = %s)", (side) => {
  const html = render({
    ...turn,
    agentId: "claude",
    status: "completed",
    events: [
      { seq: 1, kind: "command", text: "执行命令", activity: { id: "c", action: "command", state: "completed" } },
      { seq: 2, kind: "answer", text: "已修改样式" },
    ],
    changes: [{
      id: "change", path: "src/review.module.css", undone: false, canUndo: false,
      diff: "--- a/src/review.module.css\n+++ b/src/review.module.css\n@@ -1 +1,2 @@\n original\n+new\n",
    }],
  }, side);
  expect(html.match(/查看变更 · src\/review\.module\.css · 仅供查看/g)).toHaveLength(1);
  expect(html).toContain("新增 1 行");
  expect(html).not.toContain("撤销本轮变更");
});

it.each([false, true])("reserves the sunrise for model waits, never live text or steers (side = %s)", (side) => {
  const answer = turn.events[0];
  const steer = { seq: 2, kind: "steer", text: "补充说明" } as const;
  for (const events of [[], [answer, steer]]) {
    const html = render({ ...turn, events }, side);
    expect(html.match(/data-reply-progress\b/g)).toHaveLength(1);
    expect(html).toMatch(/data-reply-progress.*data-everon-spinner.*处理中…/s);
    if (events.length) expect(html).toMatch(/补充说明.*data-reply-progress/s);
    expect(html).not.toContain("data-reply-actions");
  }
  expect(render({ ...turn, events: [answer] }, side)).not.toMatch(/data-reply-progress|data-everon-spinner/);
  const delegated = render(turn, side);
  expect(delegated.match(/data-tool-motion=""/g)).toHaveLength(1);
  expect(delegated).not.toContain("data-reply-progress");
});

it.each([false, true])("moves a single activity cue between parallel groups and back to the turn (side = %s)", (side) => {
  const file = { id: "a", action: "read", state: "running" } as const;
  const search = { id: "b", action: "search", state: "running" } as const;
  const task: LocalTask = { ...turn, events: [
    { seq: 1, kind: "progress", text: "Reading index.ts", activity: file },
    { seq: 2, kind: "answer", text: "同时搜索调用处" },
    { seq: 3, kind: "progress", text: "Searching for foo", activity: search },
  ] };
  const running = render(task, side);
  expect(running.match(/data-tool-motion/g)).toHaveLength(1);
  expect(running).toMatch(/<bdi[^>]*data-tool-motion="">正在搜索<\/bdi>/);
  expect(running).not.toMatch(/<svg[^>]*data-tool-motion/);
  expect(running.match(/data-reply-progress\b/g)).toHaveLength(1);
  expect(running).toMatch(/data-reply-progress.*data-everon-spinner.*处理中…/s);
  const waiting = render({ ...task, status: "waiting" }, side);
  expect(waiting.match(/<svg[^>]*lucide-shield-question/g)).toHaveLength(1);
  expect(waiting).not.toMatch(/data-everon-spinner|data-tool-motion|data-reply-progress/);
  task.events.push({ seq: 4, kind: "progress", text: "已完成", activity: { ...search, state: "completed" } });
  expect(render(task, side)).toMatch(/<bdi[^>]*data-tool-motion="">正在读取文件<\/bdi>/);
  task.events.push(
    { seq: 5, kind: "answer", text: "继续核对" },
    { seq: 6, kind: "progress", text: "已完成", activity: { ...file, state: "completed" } },
  );
  const done = render(task, side);
  expect(done).not.toContain("data-tool-motion");
  expect(done).toMatch(/继续核对.*data-reply-progress.*data-everon-spinner/s);
});

it("keeps dedicated reasoning, generated images and background replies free of duplicate progress", () => {
  const summary = render({ ...turn, events: [{ seq: 1, kind: "summary", text: "正在分析" }] });
  expect(summary.match(/data-everon-spinner/g)).toHaveLength(1);
  expect(summary).not.toContain("data-reply-progress");
  const image: LocalTask = { ...turn, events: [{
    seq: 1, kind: "progress", text: "正在生成图片",
    activity: { id: "image", action: "image-generation", state: "running" },
  }] };
  expect(render(image)).toContain("<canvas");
  expect(render(image)).not.toContain("data-reply-progress");
  expect(render({ ...image, status: "waiting" })).not.toMatch(/<canvas|data-reply-progress|data-tool-motion/);
  const background = render({ ...turn, events: [{
    seq: 1, kind: "progress", text: "后台", activity: { id: "wake", action: "background", state: "pending" },
  }] });
  expect(background).toContain("等待后台回复");
  expect(background).not.toMatch(/data-everon-spinner|data-reply-progress/);
});

it.each([false, true])("resumes progress after 59s of approval without changing command counts (side = %s)", async (side) => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const task: LocalTask = {
      ...turn,
      liveOutputRate: { phase: "waiting" },
      events: [{ seq: 1, kind: "answer", text: "开始检查" }],
    };
    const queue = new ApprovalQueue(vi.fn());
    const result = queue.ask(
      task,
      { source: "Codex", title: "执行命令", detail: "测试步骤" },
      new AbortController().signal,
      () => false,
      () => true,
    );
    vi.advanceTimersByTime(59_000);
    const waiting = render(task, side);
    expect(waiting).toContain("等待确认");
    expect(waiting).not.toMatch(/data-reply-progress|处理中…/);
    queue.decide(queue.view!.id, "once");
    expect(await result).toBe(true);
    expect(task.status).toBe("running");
    expect(render(task, side)).toContain("data-reply-progress");

    for (let i = 0; i < 10; i++) {
      task.events.push({
        seq: i + 2, kind: "command", text: "测试步骤 " + i,
        activity: { id: "cmd-" + i, action: "command", state: i < 8 ? "completed" : "failed" },
      });
    }
    const running = render(task, side);
    expect(running.match(/data-reply-progress\b/g)).toHaveLength(1);
    expect(running).toMatch(/开始检查.*已完成 8 步，2 步失败.*data-reply-progress.*处理中…/s);
    const completed = render({ ...task, status: "completed" }, side);
    expect(completed).toContain("已完成 8 步，2 步失败");
    expect(completed).not.toMatch(/data-reply-progress|处理中…/);
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])("omits reply progress for non-running statuses and dedicated compaction (side = %s)", (side) => {
  const statuses = ["waiting", "completed", "cancelled", "failed", "interrupted", "queued", "scheduled"] as const;
  for (const status of statuses) {
    expect(render({ ...turn, status }, side)).not.toMatch(/data-reply-progress|处理中…/);
  }
  expect(render({ ...turn, compact: true, events: [] }, side)).not.toMatch(/data-reply-progress|处理中…/);
});

it.each([false, true])("keeps only the latest actionable reply visible by default (side = %s)", (side) => {
  const answers: LocalTask[] = [
    { ...turn, id: "old", status: "completed" },
    { ...turn, id: "new", status: "completed" },
    { ...turn, id: "empty", status: "completed", events: [] },
    turn,
  ];
  const latest = answers.findLast(hasReplyActions);
  expect(latest?.id).toBe("new");
  const [old, current, empty, streaming] = answers.map((task) => render(task, side, true, task === latest));
  expect(old).toContain('data-latest="false"');
  expect(current).toContain('data-latest="true"');
  for (const html of [old, current]) {
    expect(html).toContain("data-reply-turn");
    const actions = html.split("data-reply-actions")[1];
    expect(actions).toContain('aria-label="复制回复"');
    expect(actions).toContain("data-best-copy-text");
    expect(actions).toContain('title="从此处创建分支"');
    expect(actions).toContain("lucide-git-fork");
    expect(actions.includes('aria-label="引用到主对话"')).toBe(side);
  }
  expect(empty).not.toContain("data-reply-actions");
  expect(streaming).not.toContain("data-reply-actions");
  expect(render(answers[0], side, false)).not.toContain("从此处创建分支");
});

it.each([false, true])("places delegation in the transcript with side chat = %s", (side) => {
  const html = render(turn, side);
  expect(html).toMatch(/开始检查.*data-subagent-group.*核对变更.*开始工作.*汇总发现/s);
  expect(html).not.toMatch(/opaque-child-key|内部阶段参数|audit_changes/);
  const hidden = render(turn, side, false);
  expect(hidden).toContain("data-subagent-group");
  expect(hidden).not.toMatch(/opaque-child-key|内部阶段参数|核对变更|audit_changes/);
});

it.each([false, true])("keeps attachment anchors but gates file actions in shared turns (side = %s)", (side) => {
  const task: LocalTask = {
    ...turn,
    status: "waiting",
    context: [
      { kind: "file", label: "src/data.ts" },
      { kind: "selection", label: "src/reader.ts:3-6" },
      { kind: "directory", label: "src" },
    ],
  };
  const allowed = render(task, side);
  expect(allowed).toMatch(/data-slot="message-header".*Codex.*parent.*等待确认/s);
  expect(allowed).toContain('aria-label="预览文件 src/data.ts"');
  expect(allowed).toContain('aria-label="预览文件 src/reader.ts:3-6"');
  expect(allowed.match(/aria-label="预览文件 /g)).toHaveLength(2);
  const denied = render(task, side, false);
  expect(denied).not.toContain('aria-label="预览文件 ');
  for (const html of [allowed, denied]) {
    expect(html).toContain('aria-label="本轮附件"');
    expect(html.match(/data-message-part="[^"]+input:\d"/g)).toHaveLength(3);
  }
});

it("retains one completed group in history and introduces no row for ordinary turns", () => {
  const html = render({
    ...turn,
    status: "completed",
    events: [...turn.events, {
      seq: 4, kind: "progress", text: "内部阶段参数",
      activity: {
        id: "tool1", action: "tool", state: "completed",
        subagent: { key: "opaque-child-key", result: "独立结果" },
      },
    }],
  });
  expect(html.match(/data-subagent-group=/g)).toHaveLength(1);
  expect(html).toMatch(/data-subagent-group.*data-phase="complete".*aria-expanded="false"/s);
  expect(html).not.toMatch(/独立结果|内部阶段参数/);
  expect(render({ ...turn, events: turn.events.slice(0, 1) })).not.toContain("data-subagent-group");
});

it("marks an error notice separately from the interrupted turn and preserves source order", () => {
  const html = render({
    ...turn,
    status: "interrupted",
    events: [
      { seq: 1, kind: "answer", text: "正在读取" },
      { seq: 2, kind: "error", text: "读取失败" },
    ],
  });
  expect(html).toMatch(/已中断.*正在读取.*data-level="error".*读取失败.*系统不会自动重试/s);
  expect(html).not.toContain("data-reply-actions");
});
