import { bindTasks } from "./plugin-tasks";
import type { PackageOpen, PluginHost, PluginView } from "@best/workspace";
import type { PageEvent, PluginBridge } from "../../shared/plugins";

function bridge() {
  return (window as Window & { bestPlugins?: PluginBridge }).bestPlugins;
}

let current: { key: string; url?: string; id: string; version: number; user: number } | undefined;

function open({ container, target, signal, onStatus, onReturn }:
  PackageOpen | Parameters<PluginHost["open"]>[0]): PluginView {
  const host = bridge();
  const key = crypto.randomUUID();
  const close = () => {
    signal.removeEventListener("abort", close);
    if (current?.key !== key) return;
    current = undefined;
    host?.close(key);
  };
  const focus = () => {
    if (current?.key === key) host?.focus(key);
  };
  if (signal.aborted) return { focus, close };
  if (!host || !container.isConnected || document.querySelector("[data-plugin-container]:not([data-plugin-task-viewport])") !== container) {
    onStatus("blocked");
    return { focus, close };
  }
  if (current) host.close(current.key);
  const { installationId: id, version, userId: user } = target;
  const url = "binding" in target ? target.binding.url : undefined;
  current = { key, id, version, user, url };
  signal.addEventListener("abort", close, { once: true });
  const notify = (status: PageEvent) => {
    if (current?.key !== key || signal.aborted) return;
    if (status === "return") onReturn();
    else onStatus(status);
  };
  try {
    if ("binding" in target) host.open(key, id, version, user, notify);
    else {
      const { revisionId, viewId, packageDigest } = target;
      host.openPackage(key, {
        userId: user, installationId: id, version, revisionId, viewId, packageDigest,
      }, notify);
    }
  } catch {
    close();
    onStatus("blocked");
  }
  return { focus, close };
}

type AppRequest = Readonly<
  Pick<PackageOpen, "container" | "target" | "signal" | "onStatus" | "onReturn"> & {
    current(): boolean;
    readSignal: AbortSignal;
    endRead(): void;
  }
>;

const appMount = {
  kind: "electron" as const,
  open(request: AppRequest): PluginView {
    const { container, target, signal, readSignal, onReturn, onStatus } = request;
    const host = bridge();
    const key = crypto.randomUUID();
    const endAppRead = host?.endAppRead;
    let ended = false;
    function stopRead() {
      if (ended || signal.aborted || current?.key !== key) return;
      ended = true;
      try {
        if (!endAppRead) return close();
        endAppRead(key);
      } catch {
        close();
        onStatus("expired");
      }
    }
    const close = () => {
      signal.removeEventListener("abort", close);
      readSignal?.removeEventListener("abort", stopRead);
      if (current?.key !== key) return;
      current = undefined;
      host?.close(key);
    };
    function live() {
      if (current?.key !== key || signal.aborted) return false;
      if (container.isConnected && request.current()) return true;
      close();
      return false;
    }
    const view = {
      close,
      focus() {
        if (live()) host?.focus(key);
      },
    };
    if (signal.aborted) return view;
    if (
      !readSignal ||
      readSignal.aborted ||
      typeof request.endRead !== "function" ||
      !host?.openApp ||
      !endAppRead ||
      !container.isConnected ||
      !request.current() ||
      document.querySelector("[data-plugin-container]:not([data-plugin-task-viewport])") !==
        container
    ) {
      onStatus("blocked");
      return view;
    }
    if (current) host.close(current.key);
    const { userId, installationId, revisionId, version, viewId, packageDigest } = target;
    current = { key, id: installationId, user: userId, version };
    signal.addEventListener("abort", close, { once: true });
    readSignal.addEventListener("abort", stopRead, { once: true });
    try {
      host.openApp(
        key,
        { userId, installationId, revisionId, version, viewId, packageDigest },
        (status) => {
          if (!live()) return;
          if (status === "read-ended") {
            if (ended) return;
            ended = true;
            readSignal.removeEventListener("abort", stopRead);
            request.endRead();
          } else if (status === "return") onReturn();
          else onStatus(status);
        },
      );
    } catch {
      close();
      if (!signal.aborted) onStatus("blocked");
    }
    return view;
  },
};

export const desktopPluginHost: PluginHost & { readonly appMount?: typeof appMount } = {
  get appMount() {
    const host = typeof window !== "undefined" && bridge();
    return host && typeof host.openApp === "function" && typeof host.endAppRead === "function"
      ? appMount
      : undefined;
  },
  bindTasks,
  open,
  get openPackage() {
    return typeof window !== "undefined" && bridge()?.openPackage ? open : undefined;
  },

  async openExternal(target, signal) {
    const host = bridge();
    const view = current;
    if (!host || !view?.url || signal.aborted || target.userId !== view.user ||
      target.installationId !== view.id || target.version !== view.version ||
      target.binding.url !== view.url) return false;
    const cancel = () => host.cancel(view.key);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await host.external(view.key) && !signal.aborted && current === view;
    } catch {
      return false;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  },
};
