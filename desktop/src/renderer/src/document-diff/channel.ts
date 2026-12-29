/// <reference types="vite/client" />
import { ipcRenderer, type IpcRendererEvent } from "electron";
import type { DiffViewHost, DisplayPage, SaveOutcome } from "./session";

type Mount = (host: DiffViewHost) => () => void;
type Pending =
  | { kind: "read"; resolve(page: DisplayPage): void; reject(): void }
  | { kind: "save"; resolve(result: SaveOutcome): void; reject(): void };

function bind(port: MessagePort, mount: Mount) {
  const life = new AbortController();
  let pending: Pending | undefined;
  let remove: (() => void) | undefined;

  function clear(reply: "back" | "cleared") {
    if (life.signal.aborted) return;
    port.onmessage = null;
    port.onmessageerror = null;
    port.removeEventListener("close", close);
    life.abort();
    pending?.reject();
    pending = undefined;
    try {
      remove?.();
      port.postMessage(reply);
    } catch {
      // Withhold acknowledgement on unmount failure. Main will block reuse.
    } finally {
      remove = undefined;
      port.close();
    }
  }
  function close() {
    clear("cleared");
  }
  function request(op: string, next: Pending) {
    if (pending || life.signal.aborted) return next.reject();
    pending = next;
    try {
      port.postMessage(op);
    } catch {
      close();
    }
  }
  port.onmessage = ({ data, ports }) => {
    for (const extra of ports) extra.close();
    if (ports.length || data === "expire" || !pending) return close();
    const reply = pending;
    pending = undefined;
    if (reply.kind === "read") {
      if (data === "failed") return reply.reject();
      if (data && typeof data === "object" && Array.isArray(data.rows)) return reply.resolve(data);
    } else if (
      data === "saved" ||
      data === "cancelled" ||
      data === "refused" ||
      data === "failed" ||
      data === "unknown"
    ) {
      return reply.resolve(data);
    }
    reply.reject();
    close();
  };
  port.onmessageerror = close;
  port.addEventListener("close", close);
  const host: DiffViewHost = {
    signal: life.signal,
    read(direction) {
      if (direction !== "first" && direction !== "next" && direction !== "previous")
        return Promise.reject();
      return new Promise((resolve, reject) =>
        request(direction, { kind: "read", resolve, reject }),
      );
    },
    saveAs(...args: unknown[]) {
      if (args.length) return Promise.reject();
      return new Promise((resolve, reject) => request("save", { kind: "save", resolve, reject }));
    },
    back: () => clear("back"),
  };
  try {
    remove = mount(Object.freeze(host));
  } catch {
    life.abort();
    pending?.reject();
    pending = undefined;
    port.close();
  }
  return close;
}

// Bundle with the trusted sandbox preload. No window message, exposed bridge,
// global port, task locator, or registration in the plugin preload.
export function receiveDiffViews(mount: Mount) {
  if (
    !process.isMainFrame ||
    !process.contextIsolated ||
    !process.sandboxed ||
    location.origin !== "https://best.invalid"
  )
    throw new Error("查看不可用");
  let close: (() => void) | undefined;
  function accept(event: IpcRendererEvent, payload: unknown, ...extra: unknown[]) {
    if (event.ports.length !== 1 || payload !== null || extra.length) {
      for (const port of event.ports) port.close();
      return;
    }
    close?.();
    close = bind(event.ports[0], mount);
  }
  function detach() {
    ipcRenderer.off("best:document-diff", accept);
    window.removeEventListener("pagehide", detach);
    close?.();
    close = undefined;
  }
  ipcRenderer.on("best:document-diff", accept);
  window.addEventListener("pagehide", detach, { once: true });
  return detach;
}
