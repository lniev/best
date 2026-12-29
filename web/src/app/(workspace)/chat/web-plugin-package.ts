import type {
  PackageOpen,
  PluginHostStatus,
  PluginView,
} from "@best/workspace";
import {
  createPluginRuntime,
  createPluginLink,
  readPluginOffer,
  PLUGIN_RUNTIME_TIMEOUT_MS,
  readPluginRuntimeStatus,
  type PluginRuntimeDocument,
} from "@best/workspace/plugin-runtime";
import type {
  PluginTaskPlatform,
  PluginTaskView,
} from "@best/workspace/plugin-task-host";
import { createPluginFrame } from "./plugin-document";

// Only this fixed parent permits the runtime's Worker and embedded PNGs.
// It blocks navigation by the opaque inner document, including self-navigation.
const wrapper = `<!doctype html><base href="about:blank">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none'; worker-src blob:; img-src data:; base-uri 'none'; form-action 'none'">
<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><body>`;

export function supportsPluginPackage() {
  return (
    typeof window !== "undefined" &&
    globalThis.isSecureContext &&
    !!globalThis.crypto?.subtle &&
    typeof MutationObserver === "function" &&
    typeof Worker === "function" &&
    typeof MessageChannel === "function" &&
    typeof URL.createObjectURL === "function" &&
    "SecurityPolicyViolationEvent" in window &&
    "srcdoc" in HTMLIFrameElement.prototype &&
    "sandbox" in HTMLIFrameElement.prototype
  );
}

export function createPackageView(
  {
    container,
    signal: lease,
    trustedApp = false,
    onStatus,
  }: Pick<PackageOpen, "container" | "signal" | "onStatus"> & {
    trustedApp?: boolean;
  },
  release: () => void,
  sdk?: {
    instances: Map<string, HTMLElement>;
    ticket: PluginTaskView;
    openView: PluginTaskPlatform["openView"];
    current(): boolean;
  },
  staged = false,
) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const deadline = Date.now() + PLUGIN_RUNTIME_TIMEOUT_MS;
  const timer = setTimeout(() => fail("timeout"), PLUGIN_RUNTIME_TIMEOUT_MS);
  let shell: HTMLIFrameElement | undefined;
  let frame: HTMLIFrameElement | undefined;
  let port: MessagePort | undefined;
  let attached = false;
  let source: Window | null = null;
  let loaded = false;
  let ready = false;
  let displayed = false;
  let instanceId: string | undefined;
  function activate() {
    if (!displayed || !shell || !current()) return false;
    if (sdk && instanceId) sdk.instances.set(instanceId, container);
    // The trusted viewport hides (without replacing) the original page while navigating.
    shell.style.visibility = trustedApp ? "inherit" : "visible";
    return true;
  }

  const view: PluginView = {
    focus() {
      if (displayed && current() && container.dataset.obscured !== "true")
        frame?.focus();
    },
    close() {
      if (signal.aborted) return;
      lifetime.abort();
      clearTimeout(timer);
      observer.disconnect();
      port?.close();
      sdk?.ticket.close();
      release();
      shell?.remove();
      frame = shell = undefined;
    },
  };

  function fail(status: Exclude<PluginHostStatus, "displayed" | "loading">) {
    if (signal.aborted) return;
    view.close();
    onStatus(status);
  }

  function current() {
    if (signal.aborted || lease.aborted) return false;
    if (
      (trustedApp && source && source !== frame?.contentWindow) ||
      (sdk &&
        (sdk.ticket.signal.aborted ||
          !sdk.current() ||
          (source && source !== frame?.contentWindow))) ||
      document.hidden ||
      !navigator.onLine ||
      !container.isConnected ||
      (shell && shell.parentNode !== container) ||
      (frame && (!frame.isConnected || !frame.contentWindow))
    ) {
      fail("expired");
      return false;
    }
    if (!displayed && Date.now() >= deadline) {
      fail("timeout");
      return false;
    }
    return true;
  }

  // Also release a detached viewport if it disappears between React commits.
  const observer = new MutationObserver(current);
  lease.addEventListener("abort", view.close, { once: true, signal });
  window.addEventListener("pagehide", () => fail("expired"), { signal });
  window.addEventListener("offline", () => fail("expired"), { signal });
  document.addEventListener("visibilitychange", current, { signal });

  sdk?.ticket.signal.addEventListener("abort", () => fail("expired"), {
    once: true,
    signal,
  });
  function reveal() {
    if (!loaded || !ready || displayed || !current()) return;
    // The workspace synchronously rechecks the login, catalog and lease on
    // status changes. It can revoke this view before the first visible paint.
    onStatus("displayed");
    if (!current() || !shell) return;
    clearTimeout(timer);
    displayed = true;
    if (!staged) activate();
  }

  function attach(runtime: PluginRuntimeDocument) {
    if (!sdk || !loaded || !port || attached || !current()) return;
    attached = true;
    try {
      instanceId = runtime.instanceId;
      signal.addEventListener(
        "abort",
        () => sdk.instances.delete(runtime.instanceId),
        { once: true },
      );
      sdk.ticket.attach(runtime, createPluginLink(port), {
        current,
        context: () => ({
          platform: "web",
          locale: "zh-CN",
          theme: document.documentElement.classList.contains("dark")
            ? "dark"
            : "light",
        }),
        openView: sdk.openView,
        onStatus(status) {
          if (status !== "ready") return fail(status);
          ready = true;
          reveal();
        },
      });
    } catch {
      fail("blocked");
    }
  }

  function loadedFrame(runtime: PluginRuntimeDocument, event: Event) {
    if ((sdk || trustedApp) && !event.isTrusted) return;
    if (!current()) return;
    if (loaded || frame?.contentDocument !== null) return fail("blocked");
    loaded = true;
    if (sdk) return attach(runtime);
    reveal();
  }

  function receive(runtime: PluginRuntimeDocument, event: MessageEvent) {
    if (sdk) {
      const next = readPluginOffer(runtime, source, event);
      if (!next) return;
      if (port || !current()) {
        next.close();
        return fail("blocked");
      }
      port = next;
      return attach(runtime);
    }
    if (
      !event.isTrusted ||
      event.origin !== "null" ||
      !event.source ||
      event.source !== frame?.contentWindow ||
      event.ports.length
    )
      return;
    const status = readPluginRuntimeStatus(runtime.instanceId, event.data);
    if (!status || !current()) return;
    if (status !== "ready") return fail(status);
    ready = true;
    reveal();
  }

  function mountFrame(runtime: PluginRuntimeDocument) {
    if (!current() || !shell) return;
    if (frame) return fail("blocked");
    const doc = shell.contentDocument;
    if (
      !doc?.body ||
      doc.URL !== "about:srcdoc" ||
      doc.baseURI !== "about:blank"
    )
      return fail("blocked");
    try {
      // Revalidate after asynchronous projection, before executing anything.
      onStatus("loading");
      if (!current()) return;
      doc.addEventListener("securitypolicyviolation", () => fail("blocked"), {
        signal,
      });
      frame = createPluginFrame(doc);
      frame.addEventListener("error", () => fail("failed"), { signal });
      frame.addEventListener("load", (event) => loadedFrame(runtime, event), {
        signal,
      });
      window.addEventListener("message", (event) => receive(runtime, event), {
        signal,
      });
      frame.srcdoc = runtime.html;
      doc.body.append(frame);
      source = frame.contentWindow;
      if (sdk && !source) return fail("blocked");
      observer.observe(doc.body, { childList: true });
      if (sdk || trustedApp) {
        const navigation = new MutationObserver(() => fail("blocked"));
        signal.addEventListener("abort", () => navigation.disconnect(), {
          once: true,
        });
        for (const node of [shell, frame])
          navigation.observe(node, {
            attributes: true,
            attributeFilter: ["src", "srcdoc", "sandbox"],
          });
      }
    } catch {
      fail("failed");
    }
  }

  function mount(runtime: PluginRuntimeDocument) {
    if (!current()) return;
    if (!!runtime.sdk !== !!sdk) return fail("blocked");
    shell = document.createElement("iframe");
    shell.title = "静态包隔离容器";
    shell.referrerPolicy = "no-referrer";
    shell.style.cssText =
      "display:block;width:100%;height:100%;border:0;visibility:hidden";
    shell.srcdoc = wrapper;
    shell.addEventListener("error", () => fail("failed"), { signal });
    shell.addEventListener(
      "load",
      (event) => {
        if (!trustedApp || event.isTrusted) mountFrame(runtime);
      },
      { signal },
    );
    container.append(shell);
  }

  function start(
    target: PackageOpen["target"],
    resources: PackageOpen["resources"],
  ) {
    if (!current()) return;
    for (let node: Node | null = container; node; node = node.parentNode)
      observer.observe(node, { childList: true });
    void createPluginRuntime({
      target,
      resources,
      signal: sdk?.ticket.signal ?? signal,
    })
      .then(mount, () => fail("blocked"))
      .catch(() => fail("failed"));
  }

  // A confirmed navigation dialog may cover the page, never replace it.
  function ownsFrame() {
    if (
      !displayed ||
      !current() ||
      !shell ||
      !frame ||
      frame.contentWindow !== source ||
      shell.contentDocument?.body !== frame.parentNode ||
      frame.contentDocument !== null ||
      (document.activeElement instanceof HTMLIFrameElement &&
        document.activeElement !== shell)
    )
      return false;
    return true;
  }

  function shown() {
    if (!ownsFrame() || !frame || !shell) return false;
    const visibility = { checkOpacity: true, checkVisibilityCSS: true };
    const rect = shell.getBoundingClientRect();
    return (
      shell.checkVisibility(visibility) &&
      frame.checkVisibility(visibility) &&
      frame.clientWidth > 0 &&
      frame.clientHeight > 0 &&
      document.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      ) === shell
    );
  }
  return { view, start, activate, ownsFrame, shown };
}
