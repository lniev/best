import type { Squares } from "@best/workspace/plugin-tasks";
import { createWebTaskBinding } from "./web-plugin-tasks";
import { pluginTargetSchema, type PluginTarget } from "@best/contracts";
import type {
  PackageOpen,
  PluginHost,
  PluginHostStatus,
  PluginView,
} from "@best/workspace";
import {
  embedDigest,
  loadPluginDocument,
  mountPluginDocument,
} from "./plugin-document";
import { createPackageView, supportsPluginPackage } from "./web-plugin-package";
import {
  createWebAppView,
  type WebAppRequest,
  type WebAppServices,
} from "./web-plugin-app";

function checkedTarget(target: PluginTarget) {
  const parsed = pluginTargetSchema.safeParse(target);
  if (!parsed.success) return null;
  const host = new URL(parsed.data.binding.url).hostname;
  const own = location.hostname.toLowerCase().replace(/\.$/, "");
  const domains = process.env.NEXT_PUBLIC_PLUGIN_PROTECTED_DOMAINS?.trim();
  const protectedDomains = domains
    ? domains
        .split(",")
        .map((domain) => domain.trim().toLowerCase().replace(/\.$/, ""))
    : [];
  if (
    !own ||
    host === own ||
    host.endsWith("." + own) ||
    own.endsWith("." + host) ||
    protectedDomains.some(
      (domain) =>
        !domain
          .split(".")
          .every((label) => /^[a-z0-9]+(?:[a-z0-9-]*[a-z0-9])?$/.test(label)) ||
        host === domain ||
        host.endsWith("." + domain) ||
        domain.endsWith("." + host),
    )
  )
    return null;
  return parsed.data;
}

function sameTarget(a: PluginTarget, b: PluginTarget) {
  return (
    a.userId === b.userId &&
    a.installationId === b.installationId &&
    a.version === b.version &&
    a.binding.url === b.binding.url
  );
}

// window.open(url, ..., "noopener,noreferrer") returns null even on success.
// Create only a fresh blank after revalidation, detach its opener synchronously,
// then navigate in that tab with no referrer. Never retry automatically.
function handOff(url: string) {
  let tab: Window | null = null;
  try {
    tab = window.open("about:blank", "_blank");
    if (!tab || tab.closed) return false;
    tab.opener = null;
    if (tab.opener !== null) {
      tab.close();
      return false;
    }
    const link = tab.document.createElement("a");
    link.href = url;
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    link.click();
    return true;
  } catch {
    tab?.close();
    return false;
  }
}

function canHandOff(status: PluginHostStatus) {
  return (
    status === "unsupported" ||
    status === "denied" ||
    status === "timeout" ||
    status === "displayed"
  );
}

type WebPluginHost = PluginHost & {
  readonly appMount?: Readonly<{
    kind: "web";
    open(request: WebAppRequest): PluginView;
  }>;
};

export function createWebPluginHost(
  squares?: Squares,
  app?: WebAppServices,
): WebPluginHost {
  const bindTasks = createWebTaskBinding(squares);
  let activeMcpApp:
    | { userId: number; view: PluginView; expire(): void }
    | undefined;
  let active:
    (PluginView & { external?(target: PluginTarget): boolean }) | undefined;
  function openPackage(options: PackageOpen) {
    if (options.signal.aborted) return { focus() {}, close() {} };
    active?.close();
    const { view, start } = createPackageView(options, () => {
      if (active === view) active = undefined;
    });
    active = view;
    start(options.target, options.resources);
    return view;
  }

  function openApp(request: WebAppRequest) {
    if (!app || request.signal.aborted || !request.current())
      throw new Error("应用已失效");
    active?.close();
    const { view, start } = createWebAppView(request, app, () => {
      if (active === view) active = undefined;
      if (activeMcpApp?.view === view) activeMcpApp = undefined;
    });
    const entry = {
      userId: request.target.userId,
      view,
      expire() {
        view.close();
        if (!request.signal.aborted) request.onStatus("expired");
      },
    };
    active = view;
    activeMcpApp = entry;
    start();
    return view;
  }

  const appMount =
    app?.auth.createPluginAppAccess &&
    supportsPluginPackage() &&
    window.top === window &&
    navigator.userActivation &&
    typeof HTMLElement.prototype.checkVisibility === "function"
      ? Object.freeze({ kind: "web" as const, open: openApp })
      : undefined;

  return {
    bindTasks,
    appMount,
    clearMcpAppData(userId: number) {
      if (activeMcpApp && activeMcpApp.userId === userId && active === activeMcpApp.view)
        activeMcpApp.expire();
    },
    get openPackage() {
      return supportsPluginPackage() ? openPackage : undefined;
    },
    open({ container, target, signal, onStatus }) {
      if (signal.aborted) return { focus() {}, close() {} };
      active?.close();
      const approved = checkedTarget(target);
      const workspace = container.closest("[data-plugin-workspace]");
      const load = new AbortController();
      let status: PluginHostStatus = "loading";
      let timer: ReturnType<typeof setTimeout> | undefined;
      let focus: (() => void) | undefined;
      let clickedAt: number | undefined;

      function recordClick(event: Event) {
        if (
          event.isTrusted &&
          event.target instanceof Element &&
          event.target.closest("button[data-plugin-external]:enabled") &&
          canHandOff(status)
        )
          clickedAt = performance.now();
      }

      const view = {
        focus() {
          if (!load.signal.aborted) focus?.();
        },
        close() {
          if (active !== view) return;
          active = undefined;
          signal.removeEventListener("abort", view.close);
          workspace?.removeEventListener("click", recordClick, true);
          clearTimeout(timer);
          load.abort();
        },
        external(next: PluginTarget) {
          const at = clickedAt;
          clickedAt = undefined;
          if (
            !approved ||
            !sameTarget(approved, next) ||
            at === undefined ||
            performance.now() - at > 5000 ||
            !canHandOff(status) ||
            signal.aborted ||
            !container.isConnected ||
            container.dataset.obscured === "true" ||
            document.hidden ||
            !navigator.userActivation?.isActive
          )
            return false;
          return handOff(next.binding.url);
        },
      };
      active = view;
      signal.addEventListener("abort", view.close, { once: true });
      workspace?.addEventListener("click", recordClick, true);

      function report(next: PluginHostStatus) {
        if (load.signal.aborted) return;
        clearTimeout(timer);
        status = next;
        if (next !== "displayed") load.abort();
        onStatus(next);
      }

      async function start() {
        if (!approved) return report("blocked");
        const url = approved.binding.url;
        const digest = embedDigest(url, process.env.NEXT_PUBLIC_PLUGIN_EMBEDS);
        if (
          !digest ||
          !globalThis.isSecureContext ||
          !globalThis.crypto?.subtle ||
          !("SecurityPolicyViolationEvent" in window) ||
          !("sandbox" in HTMLIFrameElement.prototype) ||
          !("srcdoc" in HTMLIFrameElement.prototype)
        )
          return report("unsupported");
        timer = setTimeout(() => report("timeout"), 10_000);
        onStatus("loading");
        const result = await loadPluginDocument(
          url,
          digest,
          location.origin,
          load.signal,
        );
        if (load.signal.aborted) return;
        if (typeof result === "string") return report(result);
        if (!container.isConnected) return view.close();
        focus = mountPluginDocument(
          container,
          result.html,
          load.signal,
          report,
        );
      }
      void start().catch(() => report("failed"));
      return view;
    },
    async openExternal(target, signal) {
      const next = checkedTarget(target);
      return !!next && !signal.aborted && !!active?.external?.(next);
    },
  };
}

export const webPluginHost = createWebPluginHost();

// Keep the original task writer and active view across chat route remounts.
// The server never receives a browser auth instance.
const browserHosts = new WeakMap<WebAppServices["auth"], WebPluginHost>();
export function sessionPluginHost(
  auth: WebAppServices["auth"] | undefined,
  mount: WebAppServices["mount"],
) {
  if (!auth || typeof window === "undefined") return webPluginHost;
  let host = browserHosts.get(auth);
  if (!host) {
    host = createWebPluginHost(undefined, { auth, mount });
    browserHosts.set(auth, host);
  }
  return host;
}
