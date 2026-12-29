import type { AuthClient } from "@best/auth-client";
import type { PackageOpen, PackageTarget, PluginView } from "@best/workspace";
import type {
  AppControls,
  mountPluginAppControls,
} from "@best/workspace/plugin-app-controls";
import {
  createPluginAppHost,
  type AppSources,
  type PluginAppHost,
} from "@best/workspace/plugin-app-host";
import { controlGestures } from "./web-plugin-gesture";
import { createPackageView } from "./web-plugin-package";

export type WebAppServices = Readonly<{
  auth: Pick<AuthClient, "createPluginAppAccess">;
  mount: typeof mountPluginAppControls;
}>;
export type WebAppRequest = Readonly<
  Omit<PackageOpen, "resources"> & {
    slot: HTMLElement;
    readSignal: AbortSignal;
    endRead(): void;
    current(): boolean;
    sources(signal: AbortSignal): Promise<AppSources>;
  }
>;

export function createWebAppView(
  request: WebAppRequest,
  { auth, mount }: WebAppServices,
  release: () => void,
) {
  const { container, slot, target } = request;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const reading = new AbortController();
  const read = AbortSignal.any([signal, reading.signal]);
  let page: ReturnType<typeof createPackageView> | undefined;
  let controls: AppControls | undefined;
  let root: Element | null = null;
  let activated = false;
  const view: PluginView = {
    focus() {
      if (activated && displayed()) page?.view.focus();
    },
    close() {
      if (signal.aborted) return;
      // Page teardown always stops its read. The converse is not true.
      lifetime.abort();
      release();
      controls?.unmount();
    },
  };

  function fail(status: "expired" | "blocked" | "failed" = "expired") {
    if (signal.aborted) return;
    view.close();
    if (!request.signal.aborted) request.onStatus(status);
  }
  function current(actual: PackageTarget = target) {
    return (
      !signal.aborted &&
      !request.signal.aborted &&
      actual.userId === target.userId &&
      actual.version === target.version &&
      actual.installationId === target.installationId &&
      actual.revisionId === target.revisionId &&
      actual.viewId === target.viewId &&
      actual.packageDigest === target.packageDigest &&
      window === window.top &&
      !document.hidden &&
      document.hasFocus() &&
      container.ownerDocument === document &&
      container.previousElementSibling === slot &&
      container.isConnected &&
      (read.aborted ||
        !controls ||
        (!slot.hidden &&
          root !== null &&
          root === slot.firstElementChild &&
          root.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
          }))) &&
      request.current()
    );
  }
  function displayed(actual?: PackageTarget) {
    return current(actual) && page?.shown() === true;
  }

  async function startApp() {
    request.signal.addEventListener("abort", view.close, {
      signal,
      once: true,
    });
    if (request.readSignal.aborted || !current()) return fail();
    const access = auth.createPluginAppAccess?.(target);
    const login = access?.login();
    if (
      !access ||
      !login ||
      access.signal.aborted ||
      request.readSignal.aborted ||
      signal.aborted
    )
      return fail();
    const loggedIn = () =>
      !access.signal.aborted &&
      access.login() === login &&
      Date.now() < login.expiresAt;
    // D17 alone can attest the navigation cover through current(). Never
    // infer permission to keep a hidden frame from a CSS attribute alone.
    const check = () => {
      if (!loggedIn() || !current()) return fail();
      if (!activated) return;
      const covered =
        request.readSignal.aborted &&
        container.dataset.obscured === "true" &&
        container.inert &&
        slot.hidden;
      if (!(covered ? page?.ownsFrame() : page?.shown())) fail();
    };
    let clearing = false;
    let until: number | undefined;
    function endRead() {
      if (read.aborted || (clearing && !request.readSignal.aborted)) return;
      if (!activated) return fail();
      check();
      if (signal.aborted) return;
      reading.abort();
      controls?.unmount();
      controls = undefined;
      root = null;
      if (!request.readSignal.aborted) request.endRead();
      if (signal.aborted) return;
      // App12 no longer performs its live checks after the read ends.
      const timer = setInterval(check, 1000);
      signal.addEventListener("abort", () => clearInterval(timer), {
        once: true,
      });
    }
    request.readSignal.addEventListener("abort", endRead, {
      signal: read,
      once: true,
    });
    access.signal.addEventListener("abort", () => fail(), { signal });
    // Once focus enters the opaque frame the parent may not receive a
    // second blur when the browser itself loses foreground.
    let watch: number | undefined;
    function checkFocus() {
      if (signal.aborted) return;
      if (!document.hasFocus()) return fail();
      if (document.activeElement instanceof HTMLIFrameElement)
        watch = requestAnimationFrame(checkFocus);
    }
    function stopWatching() {
      if (watch !== undefined) cancelAnimationFrame(watch);
      watch = undefined;
    }
    window.addEventListener(
      "blur",
      () => {
        stopWatching();
        check();
        if (!signal.aborted) watch = requestAnimationFrame(checkFocus);
      },
      { signal },
    );
    window.addEventListener("focus", stopWatching, { signal });
    signal.addEventListener("abort", stopWatching, { once: true });
    window.addEventListener("offline", () => fail(), { signal });
    window.addEventListener("pagehide", () => fail(), { signal });
    document.addEventListener("visibilitychange", check, { signal });

    const ready = () =>
      activated &&
      !slot.hidden &&
      slot.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      !app.signal.aborted &&
      !read.aborted &&
      !request.readSignal.aborted &&
      loggedIn() &&
      displayed();
    const gestures = controlGestures(slot, read, ready);
    const app: PluginAppHost = createPluginAppHost({
      target,
      signal: AbortSignal.any([
        read,
        request.signal,
        request.readSignal,
        access.signal,
      ]),
      login: access.login,
      post: access.post,
      current,
      displayed,
      async display(resources, owner) {
        if (page || owner.aborted || !current(resources)) return false;
        const loaded = Promise.withResolvers<boolean>();
        page = createPackageView(
          {
            container,
            signal,
            trustedApp: true,
            onStatus(status) {
              if (status === "displayed") loaded.resolve(true);
              else if (status !== "loading")
                fail(status === "blocked" ? "blocked" : "failed");
              else if (!current()) fail();
            },
          },
          () => loaded.resolve(false),
        );
        page.start(target, resources);
        // The runtime reports load + ready immediately before revealing its
        // wrapper. Inspect the original frames after that stack has returned.
        return (await loaded.promise) && displayed();
      },
      consume: gestures.consume,
      present(panel) {
        if (!controls || !ready()) throw new Error("查询已失效");
        until = "expiresAt" in panel ? Date.parse(panel.expiresAt) : undefined;
        controls.present(panel);
      },
      clear() {
        // App12 also clears the UI before signalling an unexpected failure.
        // A reentrant controls.close() does not prove the user cancelled.
        clearing = true;
        try {
          controls?.clear();
        } finally {
          clearing = false;
        }
      },
    });

    if (app.signal.aborted) return fail();
    app.signal.addEventListener(
      "abort",
      () => {
        if (until !== undefined && Date.now() >= until) endRead();
        else fail(activated ? "expired" : "failed");
      },
      { signal: read },
    );
    await app.open();
    if (read.aborted || request.readSignal.aborted || !displayed())
      return fail();
    activated = true;

    // The parent owns hidden. It only reveals the slot after this status
    // update commits, which may be later than open() and the runtime load.
    function attach() {
      if (read.aborted || controls || slot.hidden) return;
      if (!ready() || slot.childNodes.length) return fail();
      let selection: AbortController | undefined;
      const mounted = mount(slot, {
        signal: app.signal,
        current: ready,
        async sources(owner) {
          gestures.take();
          // App13 releases this scope on cancel, including while loading or
          // choosing a tool. A completed denial is the sole reusable case.
          selection = new AbortController();
          const watch = AbortSignal.any([read, selection.signal]);
          owner.addEventListener("abort", endRead, {
            signal: watch,
            once: true,
          });
          const sources = await request.sources(
            AbortSignal.any([owner, app.signal, read]),
          );
          if (sources.signal.aborted || watch.aborted || !ready()) {
            endRead();
            throw new Error("查询已失效");
          }
          sources.signal.addEventListener("abort", endRead, {
            signal: watch,
            once: true,
          });
          return sources;
        },
        input(snapshot, tool, event) {
          return gestures.send("input", event, (token) =>
            app.input(snapshot, tool, token),
          );
        },
        prepare(key, args, event) {
          return gestures.send("prepare", event, (token) =>
            app.prepare(key, args, token),
          );
        },
        async decide(key, decision, event) {
          await gestures.send(decision, event, (token) =>
            app.decide(key, decision, token),
          );
          if (decision === "deny") {
            until = undefined;
            selection?.abort();
          }
        },
        close: endRead,
      });
      if (read.aborted) mounted.unmount();
      else {
        controls = mounted;
        root = slot.firstElementChild;
        if (!ready()) fail();
      }
    }
    const observer = new MutationObserver(() => {
      try {
        check();
        attach();
      } catch {
        fail("failed");
      }
    });
    observer.observe(slot, { attributeFilter: ["hidden"] });
    observer.observe(container, {
      attributeFilter: ["inert", "data-obscured", "hidden", "style"],
    });
    signal.addEventListener("abort", () => observer.disconnect(), {
      once: true,
    });
    request.onStatus("displayed");
    attach();
  }

  return {
    view,
    start() {
      void startApp().catch(() => fail("failed"));
    },
  };
}
