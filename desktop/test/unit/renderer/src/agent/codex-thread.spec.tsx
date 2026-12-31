import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { CodexThreadState } from "@best/contracts";
import type { LocalTask } from "@best/desktop-sdk";
import {
  CodexThreadNotice,
  codexThreadQuery,
  pollCodexThread,
} from "../../../../../src/renderer/src/agent/codex-thread";
import { contextControls } from "../../../../../src/renderer/src/agent/context-usage";

const project = {
  id: "folder", name: "Demo", kind: "folder" as const, authorized: true, favorite: false, lastOpenedAt: 1,
};
const agent = {
  id: "codex" as const, name: "Codex", available: true, resume: true,
  autoCompact: true, models: [{ id: "default", name: "Default" }],
};
const turn: LocalTask = {
  id: "done", projectId: project.id, conversationId: "thread", agentId: agent.id, modelId: "default",
  prompt: "检查", status: "completed", createdAt: 1, changes: [], events: [],
};
const idle = { project, agent, agentTurns: [turn], running: undefined };

afterEach(() => vi.useRealTimers());

it("checks only the selected Codex history of an authorized, visible conversation", () => {
  expect(codexThreadQuery(idle, true)).toEqual({ projectId: project.id, conversationId: turn.conversationId });
  expect(codexThreadQuery(idle, false)).toBeUndefined();
  for (const override of [
    { project: { ...project, authorized: false } },
    { agent: { ...agent, id: "kimi" as const } },
    { agent: { ...agent, available: false } },
    { agentTurns: [] },
    { agentTurns: [{ ...turn, relocated: true as const }] },
    { agentTurns: [{ ...turn, projectId: "other" }] },
    { agentTurns: [{ ...turn, agentId: "claude" as const }] },
    { agentTurns: [{ ...turn, status: "scheduled" as const }] },
    { running: { ...turn, status: "running" as const } },
    { running: { ...turn, status: "waiting" as const } },
  ]) expect(codexThreadQuery({ ...idle, ...override }, true)).toBeUndefined();
});

it("rechecks promptly while occupied and stops when hidden, without polling through an action", async () => {
  vi.useFakeTimers();
  const read = vi.fn<() => Promise<CodexThreadState>>()
    .mockResolvedValueOnce("busy").mockResolvedValueOnce("closing")
    .mockResolvedValueOnce("available").mockRejectedValueOnce(new Error("offline"));
  let visible = true;
  const publish = vi.fn();
  const watcher = pollCodexThread(read, () => visible, publish);
  await watcher.refresh();
  await vi.advanceTimersByTimeAsync(1999);
  expect(read).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2001);
  expect(publish.mock.calls).toEqual([["busy"], ["closing"], ["available"]]);
  await vi.advanceTimersByTimeAsync(4999);
  expect(read).toHaveBeenCalledTimes(3);
  visible = false;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(3);
  visible = true;
  await watcher.refresh();
  expect(publish).toHaveBeenLastCalledWith("unknown");
  watcher.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it("coalesces repeated focus and send-failure refreshes and ignores a stale result on switch", async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<CodexThreadState>();
  const second = Promise.withResolvers<CodexThreadState>();
  const read = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const publish = vi.fn();
  const old = pollCodexThread(read, () => true, publish);
  const pending = old.refresh();
  await old.refresh();
  await old.refresh();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(read).toHaveBeenCalledOnce();
  first.resolve("available");
  await pending;
  expect(read).toHaveBeenCalledTimes(2);
  expect(publish).not.toHaveBeenCalled();
  old.stop();
  const next = pollCodexThread(async () => "closing", () => true, publish);
  await next.refresh();
  second.resolve("busy");
  await second.promise;
  expect(publish.mock.calls).toEqual([["closing"]]);
  next.stop();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["busy", "closing"] as const)("shows %s by the composer and keeps compaction read-only", (state) => {
  const reason = state === "busy" ? "会话正在其他客户端使用" : "会话正在关闭";
  const html = renderToStaticMarkup(<CodexThreadNotice state={state} />);
  expect(html).toContain('role="status"');
  expect(html).toContain(reason);
  const send = vi.fn(), edit = vi.fn(), show = vi.fn();
  for (const side of [true, false]) {
    const controls = contextControls(
      { ...idle, model: agent.models[0], pending: false, unavailable: undefined },
      { threadReason: reason, permission: "read-only", disabled: false, authorized: true, side, send, show },
    );
    expect(controls.popover.compactDisabledReason).toBe(reason);
    expect(controls.popover.compact).toBeUndefined();
    expect(controls.popover.setAutoCompact).toBeUndefined();
    expect(controls.commands.map((command) => command.name)).toEqual(["usage"]);
    expect(controls.submit("/compact", edit)).toBe(true);
    expect(controls.submit("/auto-compact", edit)).toBe(true);
  }
  expect(edit).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
