import type { PluginResources } from "@best/contracts";
import type {
  PackageTarget,
  PluginHostStatus,
  PluginView,
  WorkspaceTaskOpen,
} from "@best/workspace";
import type {
  PluginTaskHost,
  PluginTaskPlatform,
  PluginTaskView,
} from "@best/workspace/plugin-task-host";
import { TaskError } from "@best/workspace/plugin-tasks";
import { createPackageView, supportsPluginPackage } from "./web-plugin-package";

export function openTaskView(
  options: WorkspaceTaskOpen,
  host: PluginTaskHost,
  current: (target: PackageTarget, sdk: boolean) => boolean,
  instances: Map<string, HTMLElement>,
  register: (
    target: PackageTarget,
    expire: () => void,
    signal: AbortSignal,
  ) => void,
): PluginView {
  const { container, onStatus } = options;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  let page: PluginView | undefined;
  let switching = false;
  const viewport = options.intent.kind === "sidebar" ? "sidebar" : "panel";
  const mounted = () =>
    container.isConnected &&
    container.hasAttribute("data-plugin-container") &&
    container.dataset.pluginTaskViewport === viewport;
  const view: PluginView = {
    focus: () => page?.focus(),
    close: () => lifetime.abort(),
  };
  signal.addEventListener("abort", () => page?.close(), { once: true });

  function fail(status: PluginHostStatus) {
    if (signal.aborted) return;
    view.close();
    onStatus(status);
  }
  function live(target: PackageTarget, ticket?: PluginTaskView) {
    return (
      !signal.aborted &&
      mounted() &&
      !ticket?.signal.aborted &&
      current(target, !!ticket)
    );
  }

  function mount(
    target: PackageTarget,
    resources: PluginResources,
    ticket?: PluginTaskView,
  ) {
    const staged = !!page;
    const ready = Promise.withResolvers<boolean>();
    const next = createPackageView(
      {
        container,
        signal,
        onStatus(status) {
          if (signal.aborted) return;
          if (staged && page !== next.view) {
            if (status !== "loading") ready.resolve(status === "displayed");
            return;
          }
          if (status !== "loading" && status !== "displayed")
            return fail(status);
          if (!live(target, ticket)) return fail("expired");
          onStatus(status);
        },
      },
      () => ready.resolve(false),
      ticket
        ? { ticket, instances, current: () => live(target, ticket), openView }
        : undefined,
      staged,
    );
    if (!staged) page = next.view;
    next.start(target, resources);
    return { ...next, ready: ready.promise };
  }

  // Authenticate the replacement while it is hidden. A failed or cancelled
  // navigation leaves the source intact. Let U accept the handoff before
  // closing the old channel (its abort would invalidate the pending ticket).
  const openView: PluginTaskPlatform["openView"] = async (
    target,
    channel,
    prepareNext,
  ) => {
    if (
      switching ||
      channel.aborted ||
      signal.aborted ||
      !mounted() ||
      !current(target, !!prepareNext)
    )
      return false;
    switching = true;
    let ticket: PluginTaskView | undefined;
    let next: ReturnType<typeof mount> | undefined;
    let scheduled = false;
    try {
      ticket = await prepareNext?.();
      if (channel.aborted || !live(target, ticket)) return false;
      const read = AbortSignal.any([
        signal,
        channel,
        ...(ticket ? [ticket.signal] : []),
      ]);
      const destination = ticket?.target ?? target;
      const resources = await options.readResources(destination, read);
      if (read.aborted || !live(destination, ticket)) return false;
      const replacement = mount(destination, resources, ticket);
      next = replacement;
      if (
        !(await replacement.ready) ||
        read.aborted ||
        !live(destination, ticket)
      )
        return false;
      setTimeout(() => {
        switching = false;
        if (
          read.aborted ||
          !live(destination, ticket) ||
          !replacement.activate()
        ) {
          replacement.view.close();
          return;
        }
        const previous = page;
        page = replacement.view;
        previous?.close();
        onStatus("displayed");
      }, 0);
      scheduled = true;
      return true;
    } catch {
      return false;
    } finally {
      if (!scheduled) {
        next?.view.close();
        ticket?.close();
        switching = false;
      }
    }
  };

  async function start() {
    if (signal.aborted) return;
    if (!supportsPluginPackage()) return fail("unsupported");
    if (!mounted() || container.dataset.obscured !== "false")
      return fail("blocked");
    onStatus("loading");
    const ticket = await host.prepare(options.intent, signal);
    const { target } = ticket;
    if (!live(target, ticket)) return fail("expired");
    register(target, () => fail("expired"), signal);
    const resources = await options.readResources(target, ticket.signal);
    if (!live(target, ticket)) return fail("expired");
    mount(target, resources, ticket);
  }
  void start().catch((error) =>
    fail(
      error instanceof TaskError && error.code === "DENIED"
        ? "denied"
        : "expired",
    ),
  );
  return view;
}
