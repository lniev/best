import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import {
  chatTurns,
  QueuedMessages,
} from "../../../../../src/renderer/src/agent/queued-messages";

function task(id: string, status: LocalTask["status"]): LocalTask {
  return {
    id,
    prompt: id,
    agentId: "codex",
    projectId: "project",
    conversationId: "thread",
    modelId: "default",
    createdAt: 1,
    status,
    events: [],
    changes: [],
  };
}

it("hides queued drafts and pre-start removals, retaining executed and scheduled history in order", () => {
  const output = task("output", "cancelled");
  output.events.push({ kind: "answer", seq: 1, text: "已经执行" });
  const changed = task("changed", "cancelled");
  changed.changes.push({ id: "a", path: "src/a.ts", diff: "+a", undone: false });
  const kept = [
    task("done", "completed"),
    task("active", "running"),
    task("waiting", "waiting"),
    output,
    changed,
    { ...task("reservation", "cancelled"), scheduledAt: 5 },
    task("failed", "failed"),
    task("interrupted", "interrupted"),
  ];
  const input = [kept[0], task("queued", "queued"), ...kept.slice(1), task("removed", "cancelled")];
  const snapshot = structuredClone(input);
  expect(chatTurns(input)).toEqual(kept);
  expect(input).toEqual(snapshot);
});

it("shows queued drafts in order with context counts and explicit non-submit removal buttons", () => {
  const first = task("第一条", "queued");
  first.context = [{ kind: "file", label: "private.ts" }, { kind: "image", label: "preview.png" }];
  const latest = task("第二条", "queued");
  const cancel = vi.fn();
  const html = renderToStaticMarkup(
    <QueuedMessages tasks={[first, task("执行中", "running"), latest]} disabled={false} cancel={cancel} />,
  );
  expect(html).toContain("排队中 · 2");
  expect(html).toContain("当前任务完成后按顺序发送");
  expect(html).toMatch(/第一条.*2 项上下文.*移出队列，第 1 条.*第二条.*移出队列，第 2 条/);
  expect(html.match(/<button type="button"/g)).toHaveLength(2);
  expect(html).not.toMatch(/private\.ts|preview\.png|执行中|type="submit"|disabled=/);
  expect(cancel).not.toHaveBeenCalled();
});

it("disables removal during a request and hides the queue once the draft starts", () => {
  const draft = task("排队的提问", "queued");
  const render = () => renderToStaticMarkup(
    <QueuedMessages tasks={[draft]} disabled cancel={vi.fn()} />,
  );
  expect(render()).toMatch(/<button[^>]* disabled=""/);
  draft.status = "running";
  expect(render()).toBe("");
  expect(chatTurns([draft])).toEqual([draft]);
});
