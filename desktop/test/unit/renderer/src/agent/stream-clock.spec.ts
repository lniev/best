import { afterEach, expect, it, vi } from "vitest";
import { createNativeChatRevealScheduler } from "../../../../../src/renderer/src/agent/stream-clock";

function frames() {
  vi.useFakeTimers();
  let next = 0;
  const pending = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("window", {
    requestAnimationFrame(step: FrameRequestCallback) {
      pending.set(++next, step);
      return next;
    },
    cancelAnimationFrame(id: number) {
      pending.delete(id);
    },
  });
  return {
    pending,
    tick(ms = 16) {
      vi.advanceTimersByTime(ms);
      for (const step of [...pending.values()]) step(performance.now());
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("updates cheap replies together and leaves re-entrant requests for the next frame", () => {
  const { tick, pending } = frames();
  const create = createNativeChatRevealScheduler(8, 0.4);
  const rows = Array.from({ length: 7 }, () => create());
  const next = vi.fn();
  const first = vi.fn(() => rows[0].request(next));
  for (const row of rows) {
    row.stepCost(0.5);
    row.request(first);
  }
  expect(pending.size).toBe(1);
  tick();
  expect(first).toHaveBeenCalledTimes(7);
  expect(next).not.toHaveBeenCalled();
  tick();
  expect(next).toHaveBeenCalledOnce();
  expect(pending.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("does not let earlier expensive replies starve a waiting reply", () => {
  const { tick } = frames();
  const create = createNativeChatRevealScheduler(8, 0.4);
  const main = create();
  const side = create();
  main.stepCost(80);
  side.stepCost(80);
  const order: string[] = [];
  main.request(() => order.push("main"));
  side.request(() => order.push("side"));
  tick();
  expect(order).toEqual(["main"]);
  main.request(() => order.push("again"));
  tick();
  expect(order).toEqual(["main", "side"]);
  tick();
  expect(order).toEqual(["main", "side", "again"]);
});

it("yields to typing briefly and cancels both frame and timer when a turn ends", () => {
  const { tick, pending } = frames();
  const row = createNativeChatRevealScheduler(8, 0.4, () => true)();
  const step = vi.fn();
  row.request(step);
  tick();
  expect(step).not.toHaveBeenCalled();
  tick();
  expect(step).toHaveBeenCalledOnce();
  row.cancel(row.request(step));
  expect(pending.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  tick(150);
  expect(step).toHaveBeenCalledOnce();
});
