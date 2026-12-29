import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { ipcRenderer } from "electron";
import { receiveDiffViews } from "../../../../../src/renderer/src/document-diff/channel";
import type { DiffViewHost } from "../../../../../src/renderer/src/document-diff/session";

vi.mock("electron", async () => ({
  ipcRenderer: new (await import("node:events")).EventEmitter(),
}));
const ipc = ipcRenderer as unknown as EventEmitter;
const topic = "best:document-diff";
class Port extends EventTarget {
  onmessage?: ((event: { data: unknown; ports: never[] }) => void) | null;
  postMessage = vi.fn();
  close = vi.fn();
  reply(data: unknown) {
    this.onmessage?.({ data, ports: [] });
  }
}
function setup() {
  const flags = { ...process, isMainFrame: true, contextIsolated: true, sandboxed: true };
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("location", { origin: "https://best.invalid" });
  vi.stubGlobal("process", flags);
  const hosts: DiffViewHost[] = [];
  const removed = vi.fn();
  const mount = (host: DiffViewHost) => {
    hosts.push(host);
    return () => removed(host.signal.aborted);
  };
  const port = new Port();
  return { flags, port, hosts, removed, mount };
}
afterEach(() => {
  vi.unstubAllGlobals();
  ipc.removeAllListeners();
});

it.each(["sandboxed", "isMainFrame", "contextIsolated", "origin"] as const)(
  "requires trusted %s before listening",
  (key) => {
    const f = setup();
    if (key === "origin") vi.stubGlobal("location", { origin: "https://plugin.invalid" });
    else f.flags[key] = false;
    expect(() => receiveDiffViews(f.mount)).toThrow();
    expect(ipc.listenerCount(topic)).toBe(0);
  },
);

it("only mounts a dedicated port, clears before acknowledging and rejects stale replies", async () => {
  const { mount, hosts, removed, port } = setup();
  const detach = receiveDiffViews(mount);
  const extra = new Port();
  ipc.emit(topic, { ports: [extra] }, null, "unexpected");
  expect(extra.close).toHaveBeenCalledOnce();
  expect(hosts).toHaveLength(0);
  ipc.emit(topic, { ports: [port] }, null);
  const [host] = hosts;
  expect(Object.keys(host).sort()).toEqual(["back", "read", "saveAs", "signal"]);
  const reply = port.onmessage!;
  const read = host.read("first");
  port.reply("expire");
  expect(host.signal.aborted).toBe(true);
  expect(removed).toHaveBeenCalledExactlyOnceWith(true);
  expect(removed.mock.invocationCallOrder[0]).toBeLessThan(
    port.postMessage.mock.invocationCallOrder[1],
  );
  reply({ data: { rows: [] }, ports: [] });
  await expect(read).rejects.toBeUndefined();
  await expect(host.saveAs()).rejects.toBeUndefined();
  expect(port.postMessage.mock.calls).toEqual([["first"], ["cleared"]]);
  detach();
  expect(ipc.listenerCount(topic)).toBe(0);
});

it("rejects approval or command substitution, serializes intent and invalidates on page exit", async () => {
  const { mount, hosts, port, removed } = setup();
  receiveDiffViews(mount);
  ipc.emit(topic, { ports: [port] }, null);
  const [host] = hosts;
  await expect(Reflect.apply(host.saveAs, host, [true])).rejects.toBeUndefined();
  await expect(Reflect.apply(host.read, host, ["save"])).rejects.toBeUndefined();
  const save = host.saveAs();
  await expect(host.read("next")).rejects.toBeUndefined();
  port.reply("cancelled");
  await expect(save).resolves.toBe("cancelled");
  window.dispatchEvent(new Event("pagehide"));
  expect(port.postMessage.mock.calls).toEqual([["save"], ["cleared"]]);
  expect(removed).toHaveBeenCalledExactlyOnceWith(true);
  expect(ipc.listenerCount(topic)).toBe(0);
});

it("cannot reuse a previous host after another authorization", async () => {
  const { mount, hosts, port } = setup();
  const detach = receiveDiffViews(mount);
  const next = new Port();
  ipc.emit(topic, { ports: [port] }, null);
  ipc.emit(topic, { ports: [next] }, null);
  expect(hosts[0].signal.aborted).toBe(true);
  await expect(hosts[0].read("first")).rejects.toBeUndefined();
  hosts[1].back();
  hosts[1].back();
  expect(port.postMessage.mock.calls).toEqual([["cleared"]]);
  expect(next.postMessage.mock.calls).toEqual([["back"]]);
  detach();
});
