/// <reference types="vite/client" />
import { afterEach, expect, it, vi } from "vitest";
import { bindTasks } from "../../../../src/renderer/src/plugin-tasks";
import type { TaskBridge, TaskReply } from "../../../../src/shared/plugin-tasks";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const life = new AbortController();
  const detach = vi.fn();
  const bridge = {
    request: vi.fn<TaskBridge["request"]>(async () => ({ targets: ["math.squares"], rows: [] })),
    open: vi.fn<TaskBridge["open"]>(),
    close: vi.fn(),
    focus: vi.fn(),
    cancel: vi.fn(),
    suspend: vi.fn(),
    revoke: vi.fn(),
    watch: vi.fn(() => detach),
  } satisfies TaskBridge;
  vi.stubGlobal("window", { bestPluginTasks: bridge });
  const container = { isConnected: true } as HTMLElement;
  vi.stubGlobal("document", { querySelector: vi.fn(() => container) });
  const approve = vi.fn();
  const tasks = bindTasks({ signal: life.signal, approve });
  const verify = () =>
    tasks.verified({ userId: 7, catalogVersion: 9, pinsVersion: 1, list: [], pinnedIds: [] }, 777);
  return { bridge, life, tasks, detach, approve, container, verify };
}

it("projects references only, isolates slots, and closes the page without ending the writer", async () => {
  const h = setup();
  await h.verify();
  expect(h.bridge.request).toHaveBeenCalledWith(expect.any(String), { kind: "verified" });
  expect(h.tasks.hostedTargets).toEqual(["math.squares"]);
  const ref = {
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    version: 1,
    viewId: "main",
    packageDigest: "f".repeat(64),
  };
  const target = { ...ref, userId: 999, files: [], approved: true };
  const signal = new AbortController();
  const opts = {
    container: h.container,
    signal: signal.signal,
    onReturn: vi.fn(),
    onStatus: vi.fn(),
    readResources: vi.fn(),
  };
  const view = h.tasks.open({ ...opts, intent: { kind: "sidebar", target } });
  const [key, intent, notify] = h.bridge.open.mock.calls[0];
  expect(intent).toEqual({ kind: "sidebar", target: ref });
  expect(document.querySelector).toHaveBeenCalledWith(
    '[data-plugin-container][data-plugin-task-viewport="sidebar"]',
  );
  notify("displayed");
  view.focus();
  expect(h.bridge.focus).toHaveBeenCalledWith(key);
  signal.abort();
  notify("blocked");
  view.close();
  expect(opts.onStatus).toHaveBeenCalledOnce();
  expect(h.bridge.close).toHaveBeenCalledExactlyOnceWith(key);
  expect(h.bridge.suspend).not.toHaveBeenCalled();
  expect(h.approve).not.toHaveBeenCalled();
  expect(opts.readResources).not.toHaveBeenCalled();
  h.tasks.open({ ...opts, signal: h.life.signal, intent: { kind: "list", taskId: "old-task" } });
  expect(document.querySelector).toHaveBeenLastCalledWith(
    '[data-plugin-container][data-plugin-task-viewport="panel"]',
  );
  h.life.abort();
  expect(h.detach).toHaveBeenCalledOnce();
  expect(h.bridge.close).toHaveBeenCalledTimes(2);
});

it("cancels a pending read, releases an upgrade and discards a stale verified response", async () => {
  const h = setup();
  await h.verify();
  let finish!: (value: TaskReply) => void;
  h.bridge.request.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const page = new AbortController();
  const read = h.tasks.readResult({ taskId: "key" }, page.signal);
  page.abort();
  finish({ items: [] });
  await expect(read).rejects.toThrow();
  expect(h.bridge.cancel).toHaveBeenCalledWith(h.bridge.request.mock.calls[1][0]);
  h.bridge.request.mockResolvedValueOnce(true);
  const release = await h.tasks.beginUpgrade(crypto.randomUUID(), h.life.signal);
  release();
  expect(h.bridge.cancel).toHaveBeenCalledWith(h.bridge.request.mock.calls[2][0]);
  h.bridge.request.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const check = h.verify();
  h.tasks.suspend();
  finish({ rows: [], targets: ["math.squares"] });
  await expect(check).rejects.toThrow();
  expect(h.tasks.hostedTargets).toEqual([]);
  h.life.abort();
});
