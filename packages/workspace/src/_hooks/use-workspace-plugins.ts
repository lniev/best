import { useLayoutEffect, useState } from "react";
import { flushSync } from "react-dom";
import type { PluginCatalogSnapshot } from "@best/contracts";
import { useWorkspaceApi } from "../api";
import { createPluginApi } from "../_lib/plugin-api";
import { createPluginImporter } from "../_lib/plugin-import";
import { createPluginBindings } from "./use-workspace-plugin-bindings";
import { createWorkspacePluginImport } from "./use-workspace-plugin-import";
import {
  createTaskApproval,
  type TaskApproval,
} from "./use-workspace-plugin-tasks";
import type { PluginHost, WorkspaceTasks } from "../_lib/plugin-host";
import type { PluginManagement } from "../_components/plugins/plugin-management";
import {
  createPluginCatalog,
  PLUGIN_LEASE_MS,
} from "./use-workspace-plugin-catalog";
import {
  createPluginView,
  type ActivePlugin,
} from "./use-workspace-plugin-view";

type Binding = {
  signal: AbortSignal;
  management: PluginManagement;
  view: ReturnType<typeof createPluginView>;
  active?: ActivePlugin;
  panel: ReturnType<typeof createPluginView>;
  page?: ActivePlugin;
  approval?: TaskApproval;
  tasks?: WorkspaceTasks;
  ready: boolean;
};

export function useWorkspacePlugins(
  host: PluginHost | undefined,
  onReturn: () => void,
  currentChat?: (id: string) => boolean,
) {
  const { api, auth } = useWorkspaceApi();
  const [binding, setBinding] = useState<Binding>();
  const session = auth.getSnapshot();
  useLayoutEffect(() => {
    if (session.status !== "authenticated" || auth.getSnapshot() !== session)
      return;
    const login = new AbortController();
    const { signal } = login;
    const userId = session.user.id;
    const client = createPluginApi(api, signal);
    const channel =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel("best:plugins:invalidate")
        : undefined;
    function notify() {
      if (signal.aborted) return;
      if (channel) channel.postMessage(null);
      else window.dispatchEvent(new Event("best:plugins:invalidate"));
    }
    function update(next: Partial<Binding>) {
      if (!signal.aborted)
        setBinding((previous) =>
          previous?.signal === signal ? { ...previous, ...next } : previous,
        );
    }
    let ready = false;
    const approval = createTaskApproval(
      signal,
      () => (ready ? catalog.current() : null),
      (value) => update({ approval: value }),
    );
    let tasks: WorkspaceTasks | undefined;
    try {
      tasks = host?.bindTasks?.({
        signal,
        approve: approval.approve,
        currentChat: (id) => !signal.aborted && !!currentChat?.(id),
      });
    } catch {
      // Keep ordinary pages available even if the task adapter cannot start.
    }
    let generation = 0;
    const events = {
      current: () => catalog.authorized(),
      canOpen: (id: string) => catalog.canOpen(id),
      verifiedAt: () => catalog.verifiedAt(),
      refresh: () => void catalog.refresh(),
      conflict: () => void catalog.conflict(),
    };
    const view = createPluginView(client, host, userId, signal, {
      ...events,
      get tasks() {
        return ready ? tasks : undefined;
      },
      app: {
        management: () => catalog.management(),
        sources: (at, life) => readTools.sources(at, life),
      },
      onReturn,
      publish: (active) => update({ active }),
    });
    const panel = createPluginView(client, host, userId, signal, {
      ...events,
      get tasks() {
        return ready ? tasks : undefined;
      },
      onReturn: () => panel.close(),
      publish: (page) => update({ page }),
    });
    function suspendTasks() {
      ++generation;
      approval.cancel();
      if (ready) update({ ready: false });
      ready = false;
      try {
        tasks?.suspend();
      } catch {
        // A detached bridge must not block local invalidation or sign-out.
      }
    }
    // Polls may complete out of order while the platform acquires its writer.
    async function verifyTasks(
      adapter: WorkspaceTasks,
      data: PluginCatalogSnapshot,
      started: number,
    ) {
      const check = ++generation;
      try {
        await adapter.verified(data, started);
        if (signal.aborted || check !== generation || !catalog.authorized())
          return;
        ready = true;
        setBinding((previous) =>
          previous?.signal === signal
            ? {
                ...previous,
                ready: true,
                management: {
                  ...previous.management,
                  hostedTargets: adapter.hostedTargets,
                },
              }
            : previous,
        );
      } catch {
        if (signal.aborted || check !== generation) return;
        suspendTasks();
        panel.invalidate();
        view.invalidateTask();
      }
    }
    function closeViews(id: string) {
      view.revoke(id);
      panel.revoke(id);
      approval.cancel(id);
    }
    let catalogVersion: number | undefined;
    let previewDeadline = 0;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    signal.addEventListener("abort", () => clearTimeout(expiry), {
      once: true,
    });
    const catalog = createPluginCatalog(client, userId, signal, {
      verified(data, started) {
        // A suspended timer must not make an old confirmation valid again.
        if (
          catalogVersion !== data.catalogVersion ||
          Date.now() >= previewDeadline
        ) {
          importer.cancel();
          imports.cancelWait();
          approval.cancel();
        }

        catalogVersion = data.catalogVersion;
        previewDeadline = started + PLUGIN_LEASE_MS;
        clearTimeout(expiry);
        expiry = setTimeout(
          () => catalog.fail(),
          Math.max(0, previewDeadline - Date.now()),
        );
        view.verified(data, started);
        panel.verified(data, started);
        if (tasks) void verifyTasks(tasks, data, started);
      },
      revoke(id) {
        closeViews(id);
        const item = catalog
          .authorized()
          ?.list.find((i) => i.installationId === id);
        if (item?.enabled && "revisionId" in item && item.sdk) {
          imports.cancelWait();
          try {
            tasks?.revoke(id);
          } catch {
            // Keep the server-side disable/remove available if the adapter fails.
            suspendTasks();
          }
        }
      },
      closeViews,
      invalidateManagement() {
        view.invalidateApp();
        readTools.invalidate();
        importer.cancel();
        imports.cancelWait();
      },
      invalidate() {
        clearTimeout(expiry);
        view.invalidate();
        panel.invalidate();
        suspendTasks();
        imports.cancelPackage();
      },
      notify,
      publish: (state) =>
        setBinding((previous) =>
          previous?.signal === signal
            ? { ...previous, management: { ...previous.management, ...state } }
            : previous,
        ),
    });
    const readTools = createPluginBindings(
      client,
      signal,
      catalog.management,
      notify,
    );
    const importer = createPluginImporter({
      userId,
      signal,
      current: catalog.management,
    });
    const imports = createWorkspacePluginImport(
      client,
      catalog,
      importer,
      !!host?.openPackage,
      signal,
      async (id, life) => {
        if (!tasks || !ready) throw new Error("任务状态暂时无法核验。");
        closeViews(id);
        return tasks.beginUpgrade(id, life);
      },
      (waitingForLocalTasks) => {
        if (signal.aborted) return;
        const publish = () =>
          setBinding((previous) =>
            previous?.signal === signal
              ? {
                  ...previous,
                  management: { ...previous.management, waitingForLocalTasks },
                }
              : previous,
          );
        // Remove the "not sent" hint before the API can start an upload.
        if (waitingForLocalTasks) publish();
        else flushSync(publish);
      },
    );
    const detach = auth.subscribe(() => {
      if (auth.getSnapshot() !== session) {
        login.abort();
        setBinding((previous) =>
          previous?.signal === signal ? undefined : previous,
        );
      }
    });
    function check() {
      if (document.hidden || !navigator.onLine) catalog.fail();
      else void catalog.refresh();
    }
    const suspend = () => catalog.fail();
    document.addEventListener("visibilitychange", check, { signal });
    document.addEventListener("freeze", suspend, { signal });
    document.addEventListener("resume", check, { signal });
    window.addEventListener("focus", check, { signal });
    window.addEventListener("pageshow", check, { signal });
    window.addEventListener("online", check, { signal });
    window.addEventListener("offline", suspend, { signal });
    window.addEventListener("pagehide", suspend, { signal });
    channel?.addEventListener("message", check, { signal });
    const timer = window.setInterval(() => {
      if (!document.hidden && navigator.onLine) void catalog.refresh(false);
    }, 5000);
    // Strict Mode may dispose this login before the first read.
    queueMicrotask(() => {
      if (signal.aborted) return;
      const {
        packageSupported,
        previewPackage,
        cancelPackage,
        installPackage,
        upgradePackage,
      } = imports;
      setBinding({
        signal,
        view,
        panel,
        tasks,
        ready: false,
        management: {
          ...catalog.actions,
          readTools,
          packageSupported,
          previewPackage,
          cancelPackage,
          installPackage,
          upgradePackage,
          hostedTargets: tasks?.hostedTargets ?? [],
          open: view.open,
          data: null,
          catalogV2: null,
          packageIssue: null,
          busy: false,
          waitingForLocalTasks: false,
          loading: true,
          error: null,
        },
      });
      check();
    });
    return () => {
      login.abort();
      detach();
      channel?.close();
      window.clearInterval(timer);
    };
  }, [api, auth, session, host, onReturn, currentChat]);
  return binding && !binding.signal.aborted ? binding : undefined;
}
