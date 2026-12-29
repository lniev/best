import { afterEach, expect, it, vi } from "vitest";
import {
  connectLocal,
  newOrder,
  type Catalog,
  type PanelState,
} from "../../../../../src/renderer/src/local-plugins/client";
import type { DiffViewHost } from "../../../../../src/renderer/src/document-diff/session";

class Port extends EventTarget {
  onmessage?: ((event: { data: unknown; ports: never[] }) => void) | null;
  postMessage = vi.fn();
  close = vi.fn();
  reply(data: unknown) {
    this.onmessage?.({ data, ports: [] });
  }
}
const first: Catalog = {
  n: 1,
  items: [{ row: 1, name: "对比", version: "1.0", enabled: true, sidebar: true }],
  tasks: [],
  pins: [],
  compare: null,
  install: null,
  save: "save",
};
function setup() {
  const port = new Port(),
    focus = vi.fn();
  let state: PanelState = {};
  const client = connectLocal(
    port as unknown as MessagePort,
    (next) => {
      state = next;
    },
    focus,
  );
  const life = new AbortController();
  const viewer: DiffViewHost = {
    signal: life.signal,
    back: vi.fn(),
    read: vi.fn(),
    saveAs: vi.fn(),
  };
  return {
    client,
    port,
    viewer,
    focus,
    get state() {
      return state;
    },
  };
}
afterEach(() => vi.useRealTimers());

it("orders visible pins only, keeps the input immutable and supports removal", () => {
  const pins = [2, 5, 6];
  expect(newOrder(pins, 5, "up")).toEqual([5, 2, 6]);
  expect(newOrder(pins, 5, "down")).toEqual([2, 6, 5]);
  expect(newOrder(pins, 8, "pin")).toEqual([2, 5, 6, 8]);
  expect(newOrder(pins, 5, "unpin")).toEqual([2, 6]);
  expect(pins).toEqual([2, 5, 6]);
});

it("sends an intent once and ignores late callbacks after leaving", () => {
  const f = setup();
  f.port.reply(first);
  f.client.request({ action: "compare", row: 1 });
  f.client.request({ action: "compare", row: 1 });
  f.client.request({ action: "read" });
  const deliver = f.port.onmessage!;
  f.client.stop();
  f.client.stop();
  deliver({ data: { ...first, n: 2 }, ports: [] });
  f.client.request({ action: "install" });
  expect(f.port.postMessage.mock.calls.map(([m]) => m)).toEqual([
    { n: 1, action: "read" },
    { n: 2, action: "compare", row: 1 },
    { n: 3, action: "leave" },
  ]);
  expect(f.port.close).toHaveBeenCalledOnce();
});

it("recovers by reading after denial and never resubmits the rejected operation", () => {
  const f = setup();
  f.port.reply(first);
  f.client.request({ action: "install" });
  f.port.reply({ n: 2, issue: "denied" });
  expect(f.state.data).toBeUndefined();
  f.port.reply({ ...first, n: 3 });
  expect(f.state.issue).toBe("denied");
  expect(f.port.postMessage.mock.calls.map(([m]) => m.action)).toEqual(["read", "install", "read"]);
  f.client.stop();
});

it("polls active tasks, allows cancellation and ignores an older poll arriving after the command", () => {
  vi.useFakeTimers();
  const f = setup();
  const running = {
    ...first,
    tasks: [{ task: 7, row: 1, seq: 2, completed: 1, total: 3, state: "running" }],
  };
  f.port.reply(running);
  vi.advanceTimersByTime(1000);
  f.client.request({ action: "cancel", task: 7 });
  f.port.reply({ ...running, n: 3, tasks: [{ ...running.tasks[0], state: "cancelled" }] });
  f.port.reply({ ...running, n: 2 });
  vi.advanceTimersByTime(5000);
  expect(f.state.data?.tasks[0]?.state).toBe("cancelled");
  expect(f.port.postMessage.mock.calls.map(([m]) => m.action)).toEqual(["read", "read", "cancel"]);
  f.client.stop();
});

it.each([true, false])(
  "waits for both independent grants before showing save controls, port first = %s",
  (portFirst) => {
    const f = setup();
    f.port.reply(first);
    f.client.request({ action: "view", task: 7 });
    let remove: (() => void) | undefined;
    if (portFirst) remove = f.client.mount(f.viewer);
    else f.port.reply({ ...first, n: 2, save: null });
    expect(f.state.viewing).toBeUndefined();
    if (portFirst) f.port.reply({ ...first, n: 2, save: null });
    else remove = f.client.mount(f.viewer);
    expect(f.state.viewing).toBe(f.viewer);
    expect(f.state.data?.save).toBeNull();
    f.port.reply({ focus: 7 });
    expect(f.focus).not.toHaveBeenCalled();
    remove!();
    expect(f.state.viewing).toBeUndefined();
    f.port.reply({ focus: 6 });
    f.port.reply({ focus: 7 });
    f.port.reply({ focus: 7 });
    expect(f.focus.mock.calls).toEqual([[7]]);
    f.client.stop();
  },
);

it("clears a revoked session synchronously, drops the old snapshot and will not act again", () => {
  const f = setup();
  f.port.reply(first);
  f.client.request({ action: "view", task: 7 });
  f.port.reply({ ...first, n: 2 });
  f.client.mount(f.viewer);
  expect(f.state.viewing).toBe(f.viewer);
  f.port.dispatchEvent(new Event("close"));
  expect(f.state).toEqual({ issue: "stale", disconnected: true });
  f.client.request({ action: "install" });
  expect(f.port.postMessage.mock.calls.at(-1)?.[0].action).toBe("leave");
});

function service(n: number, row: number, webState: Catalog["items"][number]["webState"]): Catalog {
  return {
    ...first,
    n,
    webInstall: null,
    webOpen: null,
    items: [{ ...first.items[0], row, kind: "local-web", webState }],
  };
}

it("does not infer a web capability from an old catalog or from a file-service permission", () => {
  const f = setup();
  f.port.reply(first);
  f.client.request({ action: "installWeb" });
  f.client.request({ action: "openWeb", row: 1 });
  f.client.request({ action: "stopWeb", row: 1 });
  expect(f.port.postMessage.mock.calls).toEqual([[{ action: "read", n: 1 }]]);
  f.client.stop();
});

it("limits a web installation to a single argument-free intent and never launches on enable", () => {
  const f = setup();
  f.port.reply({ ...service(1, 5, "idle"), items: [] });
  f.client.request({ action: "installWeb" });
  f.client.request({ action: "installWeb" });
  const installed = service(2, 5, "idle");
  installed.items[0].enabled = false;
  f.port.reply(installed);
  f.client.request({ action: "openWeb", row: 5 });
  f.client.request({ action: "enable", row: 5 });
  f.port.reply(service(3, 6, "idle"));
  f.client.request({ action: "compare", row: 6 });
  f.client.request({ action: "openWeb", row: 5 });
  expect(f.port.postMessage.mock.calls).toEqual([
    [{ n: 1, action: "read" }],
    [{ n: 2, action: "installWeb" }],
    [{ n: 3, action: "enable", row: 5 }],
  ]);
  f.client.stop();
});

it("reads a fresh opening row, stops before open settles and discards late replies", () => {
  vi.useFakeTimers();
  const f = setup();
  f.port.reply(service(1, 5, "idle"));
  f.client.request({ action: "openWeb", row: 5 });
  f.client.request({ action: "openWeb", row: 5 });
  f.client.request({ action: "stopWeb", row: 5 });
  vi.advanceTimersByTime(500);
  f.port.reply(service(3, 8, "opening"));
  expect(f.state.pending).toBe("openWeb");
  f.client.request({ action: "stopWeb", row: 5 });
  f.client.request({ action: "stopWeb", row: 8 });
  f.client.request({ action: "stopWeb", row: 8 });
  vi.advanceTimersByTime(500);
  f.port.reply(service(5, 8, "stopping"));
  f.port.reply(service(4, 11, "idle"));
  f.port.reply({ n: 2, issue: "denied" });
  vi.advanceTimersByTime(2000);
  expect(f.state.data).toEqual(service(4, 11, "idle"));
  expect(f.state.issue).toBeUndefined();
  expect(f.port.postMessage.mock.calls).toEqual([
    [{ n: 1, action: "read" }],
    [{ n: 2, action: "openWeb", row: 5 }],
    [{ n: 3, action: "read" }],
    [{ n: 4, action: "stopWeb", row: 8 }],
    [{ n: 5, action: "read" }],
  ]);
  f.client.stop();
});

it("ignores an outstanding opening poll after the open reply, and only reads on reopen", () => {
  vi.useFakeTimers();
  const f = setup();
  f.port.reply(service(1, 5, "idle"));
  f.client.request({ action: "openWeb", row: 5 });
  vi.advanceTimersByTime(500);
  f.port.reply(service(2, 6, "open"));
  f.port.reply(service(3, 6, "opening"));
  expect(f.state.data?.items[0].webState).toBe("open");
  f.client.stop();
  const next = setup();
  next.port.reply(service(1, 7, "open"));
  vi.advanceTimersByTime(900);
  next.port.reply(service(2, 8, "idle"));
  vi.advanceTimersByTime(1800);
  expect(next.port.postMessage.mock.calls).toEqual([
    [{ n: 1, action: "read" }],
    [{ n: 2, action: "read" }],
  ]);
  next.client.stop();
});

it.each(["offline", "blocked"])(
  "clears the service on %s and never accepts delayed content",
  (issue) => {
    vi.useFakeTimers();
    const f = setup();
    f.port.reply(service(1, 5, "idle"));
    f.client.request({ action: "openWeb", row: 5 });
    vi.advanceTimersByTime(500);
    const delayed = f.port.onmessage!;
    f.port.reply({ n: 3, issue });
    expect(f.state.data).toBeUndefined();
    expect(f.state.issue).toBe(issue);
    delayed({ data: service(2, 5, "open"), ports: [] });
    expect(f.state.data).toBeUndefined();
    vi.advanceTimersByTime(2500);
    expect(f.port.postMessage.mock.calls.at(-1)?.[0]).toEqual({ n: 4, action: "leave" });
    expect(f.port.close).toHaveBeenCalledOnce();
  },
);

it("removes task actions for web and unrecognized rows even in a mixed response", () => {
  const f = setup();
  const web = service(1, 5, "idle");
  const task = { task: 1, row: 5, state: "running", seq: 1, completed: 0, total: 0 };
  f.port.reply({
    ...web,
    items: [...web.items, ...first.items],
    tasks: [task, { ...task, row: 55 }, { ...task, row: 1, task: 9 }],
  });
  expect(f.state.data?.tasks.map((t) => t.task)).toEqual([9]);
  f.client.stop();
});

it("drops a superseding stop too when an earlier open reports loss of authority", () => {
  vi.useFakeTimers();
  const f = setup();
  f.port.reply(service(1, 1, "idle"));
  f.client.request({ action: "openWeb", row: 1 });
  vi.advanceTimersByTime(500);
  f.port.reply(service(3, 2, "opening"));
  f.client.request({ action: "stopWeb", row: 2 });
  const late = f.port.onmessage!;
  f.port.reply({ n: 2, issue: "blocked" });
  late({ data: service(4, 3, "idle"), ports: [] });
  expect(f.state).toEqual({ issue: "blocked", disconnected: false });
  expect(f.port.close).toHaveBeenCalledOnce();
});
