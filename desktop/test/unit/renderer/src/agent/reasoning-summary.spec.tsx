import { randomUUID } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalStreamChange, LocalTask } from "@best/contracts";
import { codexEvents } from "../../../../../src/main/agent/adapters/codex/events";
import { TaskJournal } from "../../../../../src/main/storage/task-journal";
import { taskMessages } from "../../../../../src/shared/task-parts";
import { applyStreamBatch } from "../../../../../src/renderer/src/agent/stream-updates";
import { transcriptBlocks } from "../../../../../src/renderer/src/agent/activity-groups";
import { localAnswerText } from "../../../../../src/renderer/src/agent/part-text";
import { TaskTurn } from "../../../../../src/renderer/src/agent/transcript";

function task(): LocalTask {
  return {
    id: randomUUID(), projectId: randomUUID(), conversationId: randomUUID(),
    agentId: "codex", modelId: "default", prompt: "检查仓库", status: "running",
    createdAt: 1, events: [], changes: [],
  };
}

function render(row: LocalTask, authorized = true) {
  return renderToStaticMarkup(
    <TaskTurn task={row} agentName="Codex" modelName="model" busy={false}
      authorized={authorized} disabled={false} send={vi.fn()} onPreview={vi.fn()} />,
  );
}

it("keeps separate reasoning items across streaming, snapshots and journal replay", () => {
  const journal = new TaskJournal();
  const row = task();
  journal.insert(row);
  const initial = structuredClone(row);
  initial.partMessages = taskMessages(initial);
  const changes: LocalStreamChange[] = [];
  const emit = codexEvents({
    task: row, root: "/workspace", signal: new AbortController().signal, history: [],
    active() {}, bind() {}, approve: async () => false,
    emit(kind, text, activity) {
      const change = journal.append(row, kind, text, activity);
      if (change) changes.push(change);
    },
  });
  function delta(itemId: string, text: string) {
    emit("item/reasoning/summaryTextDelta", { itemId, summaryIndex: 0, delta: text });
  }
  function finish(id: string) {
    emit("item/completed", { item: { type: "reasoning", id, summary: ["duplicate"], content: ["private"] } });
  }
  delta("raw-first", "**Evaluating commit");
  delta("raw-first", " recreation**");
  finish("raw-first");
  delta("raw-second", "**Reviewing exact metadata**");
  const streamed = applyStreamBatch(
    { revision: 1, userId: 1, projects: [], agents: [], tasks: [initial] },
    { baseRevision: 1, revision: 1 + changes.length, userId: 1, changes },
  )!;
  expect(streamed.tasks[0].partMessages).toEqual(taskMessages(row));
  expect(taskMessages(row)[1].parts).toMatchObject([
    { type: "reasoning", text: "**Evaluating commit recreation**" },
    { type: "reasoning", text: "**Reviewing exact metadata**" },
  ]);
  const html = render(streamed.tasks[0]);
  expect(html).toContain("正在思考");
  expect(html).toContain("<strong>Reviewing exact metadata</strong>");
  expect(html).not.toMatch(/Evaluating commit|\*\*|思考完成|duplicate|private|raw-first/);
  expect(render(row, false)).not.toContain("Reviewing exact metadata");
  finish("raw-second");
  expect(render(row)).toMatch(/data-reasoning-group=""[^>]*data-status="completed".*aria-expanded="false"/s);
  expect(render(row)).not.toContain("Reviewing exact metadata");
  journal.append(row, "answer", "已检查");
  row.status = "completed";
  const saved = journal.persisted().tasks[0];
  expect(taskMessages(saved)).toEqual(taskMessages(row));
  expect(saved.partMessages?.[1].parts.map(part => part.type)).toEqual(["reasoning", "reasoning", "markdown"]);
  expect(localAnswerText(saved)).toBe("已检查");
  expect(render(saved)).toMatch(/data-reasoning-group=""[^>]*data-status="completed".*aria-expanded="false".*已检查/s);
  expect(render(saved)).not.toMatch(/Reviewing exact metadata|思考完成/);
});

it("keeps timing markers out of tool output and stops the timer when interrupted", () => {
  const row = task();
  const a = { id: "cs1", action: "summary", state: "running", startedAt: 10 } as const;
  row.events = [
    { seq: 1, kind: "summary", text: "**第一步**", activity: a },
    { seq: 2, kind: "progress", text: "思考完成", activity: { ...a, state: "completed", finishedAt: 3010 } },
    { seq: 3, kind: "command", text: "git status", activity: { id: "c1", action: "command", state: "completed" } },
    { seq: 4, kind: "summary", text: "**第二步**", activity: { ...a, id: "cs2", startedAt: 5010 } },
  ];
  row.status = "interrupted";
  expect(transcriptBlocks(row)).toMatchObject([{ steps: [
    { title: "**第一步**", state: "completed", startedAt: 10, finishedAt: 3010 },
    { title: "git status" },
    { title: "**第二步**", state: "interrupted" },
  ] }]);
  const html = render(row);
  expect(html).toMatch(/已思考.*3s.*git status.*思考已中断.*<strong>第二步<\/strong>/s);
  expect(html).not.toContain("正在思考");
});

it("repairs adjacent bold titles in legacy rows without changing the journal or copying private fields", () => {
  const row = task();
  const text = "**Checking SSH key access****Checking SSH key paths**";
  row.events = [{ seq: 1, kind: "summary", text }];
  const html = render(row);
  expect(html).toContain("Checking SSH key paths");
  expect(html).not.toMatch(/Checking SSH key access|\*\*|<time dateTime=/);
  expect(row.events[0].text).toEqual(text);
});

it.each(["running", "completed"] as const)("shows only the most recent command while %s, never its output", status => {
  const row = task();
  row.status = status;
  const first = { id: "c1", action: "command", state: "completed" } as const;
  const last = { id: "c3", action: "search", state: status } as const;
  row.events = [
    { seq: 1, kind: "command", text: "git status", activity: first },
    { seq: 2, kind: "output", text: "earlier output", activity: first },
    { seq: 3, kind: "summary", text: "**Next step**" },
    { seq: 4, kind: "command", text: "git log", activity: { ...first, id: "c2" } },
    { seq: 5, kind: "command", text: "rg -n\nREADME", activity: last },
    { seq: 6, kind: "output", text: "latest output", activity: last },
  ];
  const html = render(row);
  expect(html.match(/data-latest-command=/g)).toHaveLength(1);
  expect(html).toContain("rg -n README");
  expect(html).not.toMatch(/git status|git log|earlier output|latest output|aria-expanded="true"/);
  expect(render(row, false)).not.toContain("rg -n");
  expect(transcriptBlocks(row)).toMatchObject([{ steps: [
    { title: "git status", output: "earlier output" },
    { title: "**Next step**" },
    { title: "git log" },
    { title: "rg -n\nREADME", output: "latest output" },
  ] }]);
});
