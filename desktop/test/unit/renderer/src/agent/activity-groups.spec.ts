import { expect, it } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import { groupSteps, transcriptBlocks } from "../../../../../src/renderer/src/agent/activity-groups";

type Event = LocalTask["events"][number];
it("shows generated images after the answer and keeps inspected images with their steps", () => {
  const blocks = transcriptBlocks({
    agentId: "codex",
    status: "completed",
    events: [
      { seq: 1, kind: "progress", text: "查看图像", executionImageIds: ["read"] },
      { seq: 2, kind: "progress", text: "已生成图片", executionImageIds: ["output"] },
      { seq: 3, kind: "answer", text: "完成" },
      { seq: 4, kind: "progress", text: "已生成图片", executionImageIds: ["output", "output2"] },
    ],
  });
  expect(blocks).toMatchObject([
    { kind: "activity", executionImageIds: ["read"] },
    { kind: "answer", text: "完成" },
    { kind: "activity", generated: true, executionImageIds: ["output", "output2"] },
  ]);
});

function project(
  events: [Event["kind"], string, Event["activity"]?][],
  status: LocalTask["status"] = "completed",
  agentId: LocalTask["agentId"] = "codex",
) {
  return transcriptBlocks({
    agentId,
    status,
    events: events.map(([kind, text, activity], index) => ({
      seq: index + 1,
      kind,
      text,
      activity,
    })),
  });
}

it("keeps greetings free of dispatch and model waits, including historical records", () => {
  expect(
    project([["progress", "Kimi Code · Atlas"]], "running", "kimi"),
  ).toEqual([]);
  expect(
    project(
      [
        ["progress", "Best Local · Atlas"],
        ["progress", "正在等待 模型甲 的回答"],
        ["answer", "你好"],
      ],
      "completed",
      "best-local",
    ),
  ).toEqual([{ kind: "answer", seq: 3, text: "你好" }]);
  expect(
    project([
      [
        "progress",
        "started",
        { id: "dispatch", action: "dispatch", state: "completed" },
      ],
      [
        "progress",
        "waiting",
        { id: "wait1", action: "model-wait", state: "running" },
      ],
      ["answer", "你"],
      ["answer", "好"],
    ]),
  ).toEqual([{ kind: "answer", seq: 3, text: "你好" }]);
});

it("binds interleaved output and exit codes by call ID and retains reply and steering order", () => {
  const a = { id: "c1", action: "command", state: "running" } as const;
  const b = { ...a, id: "c2" };
  const result = project([
    ["command", "test", a],
    ["command", "test", b],
    ["output", "a", a],
    ["output", "b", b],
    ["answer", "正在处理"],
    ["steer", "先看结果"],
    ["progress", "退出码 1", { ...b, state: "failed" }],
    ["output", "+", a],
    ["progress", "退出码 0", { ...a, state: "completed" }],
    ["compact", "正在压缩上下文"],
    ["compact", "上下文已压缩"],
    ["error", "中断"],
  ]);
  expect(result).toMatchObject([
    {
      kind: "activity",
      steps: [
        { title: "test", state: "completed", output: "a+", note: "退出码 0" },
        { title: "test", state: "failed", output: "b", note: "退出码 1" },
      ],
    },
    { kind: "answer", text: "正在处理" },
    { kind: "steer", text: "先看结果" },
    { kind: "activity", steps: [{ action: "compact", title: "上下文已压缩" }] },
    { kind: "error", text: "中断" },
  ]);
});

it("updates ACP titles without merging identical calls or leaving interrupted steps live", () => {
  const a = { id: "a1", action: "tool", state: "pending" } as const;
  const b = { ...a, id: "a2" };
  expect(
    project(
      [
        ["progress", "读取", a],
        ["progress", "读取", b],
        ["progress", "读取 a.ts", { ...a, action: "read", state: "completed" }],
        ["progress", "读取 b.ts", { ...b, action: "read", state: "running" }],
      ],
      "interrupted",
      "kimi",
    ),
  ).toMatchObject([
    {
      steps: [
        { action: "read", title: "读取 a.ts", state: "completed" },
        { action: "read", title: "读取 b.ts", state: "interrupted" },
      ],
    },
  ]);
});

it("keeps just the latest public diff and joins adjacent public summaries", () => {
  const diff = { id: "diff", action: "diff", state: "completed" } as const;
  expect(
    project([
      ["summary", "检查"],
      ["summary", "定价"],
      ["file", "本轮文件差异", diff],
      ["output", "old", diff],
      ["file", "本轮文件差异", diff],
      ["output", "latest", diff],
    ]),
  ).toMatchObject([
    {
      steps: [
        { action: "summary", title: "检查定价" },
        { action: "diff", output: "latest" },
      ],
    },
  ]);
});

it("corrects historical Kimi searches and counts calls, not lifecycle updates", () => {
  const first = { id: "a1", action: "read", state: "pending" } as const;
  const done = { ...first, state: "completed" } as const;
  const query = "Searching for 'definitions' in src/mocks";
  const [block] = project([
    ["progress", "Grep", first],
    ["progress", query, done],
    ["progress", "Reading src/catalog.ts (lines 1-8)", { ...done, id: "a2" }],
    ["progress", query, { ...done, id: "a3", state: "failed" }],
    ["progress", "Reading src/catalog.ts (lines 9-12)", { ...done, id: "a4" }],
    ["progress", query + "/admin", { ...done, id: "a5" }],
    ["progress", "Reading tests/catalog.ts", { ...done, id: "a6" }],
    ["file", "Editing src/catalog.ts"],
    ["file", "Writing src/catalog.ts"],
  ], "completed", "kimi");
  if (block.kind !== "activity") throw new Error("missing calls");
  expect(groupSteps(block.steps)).toMatchObject([
    { label: "搜索「definitions」 · src/mocks", entries: [
      { ordinal: 1, step: { action: "search", state: "completed" } },
      { ordinal: 3, step: { action: "search", state: "failed" } },
    ] },
    { label: "读取 src/catalog.ts", entries: [{ ordinal: 2 }, { ordinal: 4 }] },
    { entries: [{ ordinal: 5 }] },
    { entries: [{ ordinal: 6 }] },
    { label: "修改 src/catalog.ts", entries: [{ ordinal: 7 }, { ordinal: 8 }] },
  ]);
});

it("keeps outputs, generic labels, multi-file edits and different target keys distinct", () => {
  const read = { id: "1", action: "read", state: "running" } as const;
  const tagged = { ...read, groupKey: "g1", state: "completed" } as const;
  const [block] = project([
    ["command", "cat a.ts", read],
    ["output", "Searching for 'test' in b", read],
    ["progress", "退出码 0", tagged],
    ["command", "head a.ts", { ...tagged, id: "2" }],
    ["command", "head a.ts", { ...tagged, id: "3", groupKey: "g2" }],
    ["progress", "读取文件"], ["progress", "读取文件"],
    ["file", "已修改文件 · a、b"], ["file", "已修改文件 · a、b"],
    ["progress", "搜索网页", { ...read, id: "4", action: "search" }],
    ["progress", "搜索网页", { ...read, id: "5", action: "search" }],
  ]);
  if (block.kind !== "activity") throw new Error("missing calls");
  const rows = groupSteps(block.steps);
  expect(rows.map(row => row.entries.length)).toEqual([2, 1, 1, 1, 1, 1, 1, 1]);
  expect(rows[0].entries[0].step).toMatchObject({
    action: "read", output: "Searching for 'test' in b", note: "退出码 0",
  });
});

it("folds legacy tool state transitions, file updates and command results without raw protocol rows", () => {
  expect(
    project([
      ["progress", "Kimi Code · Atlas"],
      ["progress", "读取 a.ts"],
      ["progress", "工具 · in_progress"],
      ["progress", "工具 · completed"],
      ["command", "rg price"],
      ["output", "prices.ts"],
      ["progress", "退出码 0"],
      ["file", "正在修改文件 · a.ts"],
      ["file", "已修改文件 · a.ts"],
    ]),
  ).toMatchObject([
    {
      steps: [
        { action: "read", title: "读取 a.ts", state: "completed" },
        {
          action: "command",
          output: "prices.ts",
          note: "退出码 0",
          state: "completed",
        },
        { action: "edit", state: "completed", title: "已修改文件 · a.ts" },
      ],
    },
  ]);
});

function withImages(
  items: [Event["kind"], string, Event["activity"]?, string[]?][],
  status: LocalTask["status"] = "completed",
) {
  return transcriptBlocks({
    agentId: "codex",
    status,
    events: items.map(([kind, text, activity, executionImageIds], index) => ({
      seq: index + 1,
      kind,
      text,
      ...(activity ? { activity } : {}),
      ...(executionImageIds ? { executionImageIds } : {}),
    })),
  });
}

it("groups execution images with interleaved tools, deduplicates and keeps text separators", () => {
  const tool = { id: "t1", action: "read", state: "completed" } as const;
  const reading = { id: "t2", action: "read", state: "running" } as const;
  expect(
    withImages([
      ["progress", "查看图像", undefined, ["i1", "i2"]],
      ["progress", "读取 a.ts", tool],
      ["progress", "查看图像", undefined, ["i2", "i3"]],
      ["progress", "读取 b.ts", reading],
      ["progress", "查看图像", undefined, ["i3"]],
      ["answer", "先看这些图"],
      ["progress", "查看图像", undefined, ["i4"]],
      ["progress", "读取 c.ts", { ...tool, id: "t3" }],
      ["steer", "继续"],
      ["progress", "查看图像", undefined, ["i1"]],
      ["progress", "读取 d.ts", { ...reading, id: "t4" }],
      ["error", "失败"],
      ["progress", "查看图像", undefined, ["i5"]],
      ["progress", "查看图像", undefined, ["i4", "i2"]],
    ], "interrupted"),
  ).toMatchObject([
    {
      kind: "activity",
      seq: 1,
      steps: [
        { title: "读取 a.ts" },
        { title: "读取 b.ts", state: "interrupted" },
      ],
      executionImageIds: ["i1", "i2", "i3"],
    },
    { kind: "answer", text: "先看这些图" },
    {
      kind: "activity",
      seq: 7,
      steps: [{ title: "读取 c.ts" }],
      executionImageIds: ["i4"],
    },
    { kind: "steer", text: "继续" },
    {
      kind: "activity",
      seq: 10,
      steps: [{ title: "读取 d.ts", state: "interrupted" }],
      executionImageIds: ["i1"],
    },
    { kind: "error", text: "失败" },
    {
      kind: "activity",
      seq: 13,
      steps: [],
      executionImageIds: ["i5", "i4", "i2"],
    },
  ]);
});

it("keeps image-only blocks and legacy events without images unchanged", () => {
  expect(withImages([["progress", "查看图像", undefined, ["a", "b"]]])).toEqual(
    [{ kind: "activity", seq: 1, steps: [], executionImageIds: ["a", "b"] }],
  );
  const legacy = project([
    ["progress", "读取 a.ts"],
    ["progress", "工具 · completed"],
    ["answer", "完成"],
  ]);
  expect(legacy).toMatchObject([
    { kind: "activity", steps: [{ title: "读取 a.ts", state: "completed" }] },
    { kind: "answer", text: "完成" },
  ]);
  expect(legacy[0]).not.toHaveProperty("executionImageIds");
});

it("recognizes image progress without relying on display text", () => {
  const tool = { id: "t1", action: "read", state: "completed" } as const;
  expect(
    withImages([
      ["progress", "图像", undefined, ["i1"]],
      ["progress", "读取 a.ts", tool],
      ["progress", "", undefined, ["i2"]],
    ]),
  ).toMatchObject([
    {
      kind: "activity",
      seq: 1,
      steps: [{ title: "读取 a.ts" }],
      executionImageIds: ["i1", "i2"],
    },
  ]);
});
