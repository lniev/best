import type { ComputerUseBridge, ComputerUseState } from "@best/desktop-sdk";
import { expect, it, vi } from "vitest";
import { createComputerStore } from "../../../../../src/renderer/src/computer-use/context";

const ISSUE = "电脑操作暂不可用，请重试。";
const TASK = "00000000-0000-4000-8000-000000000001";
const PREVIEW = { dataUrl: "data:image/png;base64,AAAA", at: 1 };

function state(patch: Partial<ComputerUseState> = {}): ComputerUseState {
  return {
    userId: 1,
    revision: 1,
    enabled: true,
    installed: true,
    accessibility: true,
    screenRecording: true,
    locked: false,
    phase: "running",
    taskId: TASK,
    history: [],
    allowedApps: [],
    ...patch,
  };
}

function setup() {
  let push: (next: ComputerUseState) => void = () => {};
  const release = vi.fn();
  const subscribe = vi.fn((listener: (next: ComputerUseState) => void) => {
    push = listener;
    return release;
  });
  const request = vi
    .fn<ComputerUseBridge["request"]>()
    .mockResolvedValue(state({ revision: 0, phase: "ready" }));
  const store = createComputerStore({ subscribe, request }, 1);
  return {
    store,
    subscribe,
    release,
    request,
    push: (n: ComputerUseState) => push(n),
  };
}

it("shares one bridge subscription across listeners and releases it with the last", () => {
  const { store, subscribe, release, request } = setup();
  const one = store.subscribe(vi.fn());
  const two = store.subscribe(vi.fn());
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith({ op: "status" });
  one();
  expect(release).not.toHaveBeenCalled();
  expect(store.snapshot().pending).toBe(true);
  two();
  expect(release).toHaveBeenCalledTimes(1);
});

it("clears previews from another account and ignores late async results", async () => {
  const { store, request, push } = setup();
  store.subscribe(vi.fn());
  await Promise.resolve();
  push(state({ revision: 1, preview: PREVIEW }));
  expect(store.snapshot().state?.preview).toEqual(PREVIEW);
  const pending = Promise.withResolvers<ComputerUseState>();
  request.mockReturnValueOnce(pending.promise);
  store.run({ op: "refresh" });
  push(state({ userId: 2, revision: 9, preview: PREVIEW }));
  expect(store.snapshot().state).toBeUndefined();
  expect(store.snapshot().pending).toBe(false);
  pending.resolve(state({ revision: 1, preview: PREVIEW }));
  await Promise.resolve();
  expect(store.snapshot().state).toBeUndefined();
});

it("keeps a newer revision over an in-flight status or refresh", async () => {
  const { store, request, push } = setup();
  store.subscribe(vi.fn());
  const status = Promise.withResolvers<ComputerUseState>();
  const refresh = Promise.withResolvers<ComputerUseState>();
  request
    .mockReturnValueOnce(status.promise)
    .mockReturnValueOnce(refresh.promise);
  await Promise.resolve();
  push(state({ revision: 2, phase: "ready" }));
  store.run({ op: "refresh" });
  status.resolve(state({ revision: 1, phase: "idle" }));
  refresh.resolve(state({ revision: 1, phase: "idle" }));
  await Promise.resolve();
  await Promise.resolve();
  expect(store.snapshot().state).toMatchObject({ revision: 2, phase: "ready" });
});

it("requests stop and decide synchronously while a command is loading", () => {
  const { store, request } = setup();
  store.subscribe(vi.fn());
  const loading = Promise.withResolvers<ComputerUseState>();
  request.mockReturnValueOnce(loading.promise);
  store.run({ op: "enable", enabled: true });
  expect(store.snapshot().pending).toBe(true);
  store.run({ op: "stop", taskId: TASK });
  store.run({ op: "decide", id: TASK, choice: null });
  expect(request).toHaveBeenCalledTimes(4);
  expect(request).toHaveBeenLastCalledWith({
    op: "decide",
    id: TASK,
    choice: null,
  });
  expect(request).toHaveBeenCalledWith({ op: "stop", taskId: TASK });
});

it("reports a safe error on rejection or throw and allows retry", async () => {
  const { store, request } = setup();
  store.subscribe(vi.fn());
  await Promise.resolve();
  request.mockRejectedValueOnce(new Error("boom"));
  store.run({ op: "refresh" });
  await Promise.resolve();
  expect(store.snapshot().issue).toBe(ISSUE);
  expect(store.snapshot().pending).toBe(false);
  request.mockImplementationOnce(() => {
    throw new Error("sync");
  });
  store.run({ op: "refresh" });
  expect(store.snapshot().issue).toBe(ISSUE);
  request.mockResolvedValueOnce(state({ revision: 3, phase: "ready" }));
  store.run({ op: "refresh" });
  await Promise.resolve();
  expect(store.snapshot().issue).toBeUndefined();
  expect(store.snapshot().state?.revision).toBe(3);
});

it("resets on lifecycle reset and refreshes with a cleared revision on resume", async () => {
  let push: (next: ComputerUseState) => void = () => {};
  let lifecycle: (event: "reset" | "resume") => void = () => {};
  const release = vi.fn();
  const releaseLifecycle = vi.fn();
  const request = vi.fn<ComputerUseBridge["request"]>();
  request.mockResolvedValueOnce(state({ revision: 5, preview: PREVIEW }));
  const bridge: ComputerUseBridge = {
    subscribe(listener) {
      push = listener;
      return release;
    },
    request,
    onLifecycle(listener) {
      lifecycle = listener;
      return releaseLifecycle;
    },
  };
  const store = createComputerStore(bridge, 1);
  const stop = store.subscribe(vi.fn());
  await Promise.resolve();
  expect(store.snapshot().state?.revision).toBe(5);

  lifecycle("reset");
  expect(store.snapshot().state).toBeUndefined();
  expect(store.snapshot().pending).toBe(false);

  // Late pushes and queued commands are ignored while reset is active.
  push(state({ revision: 6, preview: PREVIEW }));
  expect(store.snapshot().state).toBeUndefined();
  store.run({ op: "refresh" });
  expect(request).toHaveBeenCalledTimes(1);

  let late: PromiseWithResolvers<ComputerUseState> | undefined;
  request.mockImplementationOnce(
    () => (late = Promise.withResolvers<ComputerUseState>()).promise,
  );
  lifecycle("resume");
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith({ op: "status" });
  expect(store.snapshot().pending).toBe(true);
  lifecycle("reset");
  late?.resolve(state({ revision: 7, preview: PREVIEW }));
  await Promise.resolve();
  await Promise.resolve();
  expect(store.snapshot().state).toBeUndefined();
  expect(store.snapshot().pending).toBe(false);

  request.mockResolvedValueOnce(state({ revision: 1, phase: "idle" }));
  lifecycle("resume");
  expect(request).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenLastCalledWith({ op: "status" });
  await Promise.resolve();
  expect(store.snapshot().state?.revision).toBe(1);

  stop();
  expect(release).toHaveBeenCalledTimes(1);
  expect(releaseLifecycle).toHaveBeenCalledTimes(1);
});
