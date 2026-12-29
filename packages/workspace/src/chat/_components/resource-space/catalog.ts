import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CloudAttachment, ResourceCatalog } from "@best/contracts";
import { useWorkspaceApi } from "../../../api";
import { LIBRARY_REMOVED } from "../file-library/api";
import { type ProjectSource, type Resource } from "./model";
import { createDiskClient, nativeBridge } from "./native";
import { createCloudSpaceClient, fileResource, listFiles } from "./cloud";

export type Catalog = ResourceCatalog;

const emptyCatalog = (): Catalog => ({
  spaces: [],
  rules: [],
  stars: [],
  recent: [],
  threads: {},
});

function reconcile(previous: Resource[], next: Resource[]): Resource[] {
  const map = new Map(previous.map((item) => [item.id, item]));
  return next.map((item) => {
    const old = map.get(item.id);
    if (
      old &&
      old.version === item.version &&
      old.path === item.path &&
      old.updated === item.updated &&
      old.page === item.page
    ) {
      return old;
    }
    return item;
  });
}

export function useCatalog(userId: string, projects?: ProjectSource) {
  const { api, auth } = useWorkspaceApi();
  const [cloudItems, setCloudItems] = useState<Resource[]>([]);
  const [localItems, setLocalItems] = useState<Resource[]>([]);
  const [projectResult, setProjectResult] = useState<{
    key: string;
    items: Resource[];
  } | null>(null);
  const [catalog, setCatalog] = useState<Catalog>(emptyCatalog);
  const [loading, setLoading] = useState(true);
  const [diskComplete, setDiskComplete] = useState(-1);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const [revealError, setRevealError] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [root, setRoot] = useState("");
  const [migrationCount, setMigrationCount] = useState(0);
  const [ready, setReady] = useState(false);
  const [partial, setPartial] = useState(false);
  const [diskError, setDiskError] = useState("");

  const projectsRef = useRef(projects);
  const projectsKey = projects?.key ?? "";
  const dirtyRef = useRef(false);
  const catalogLoadedRef = useRef(false);
  const diskItemsRef = useRef<Resource[]>([]);
  const cloudItemsRef = useRef<Resource[]>([]);

  useEffect(() => {
    projectsRef.current = projects;
  }, [projects]);

  const [diskClient] = useState(() => {
    const bridge = nativeBridge();
    if (!bridge) return null;
    return createDiskClient(bridge, userId);
  });
  const native = diskClient !== null;
  const diskLoading = native && diskComplete !== refreshTick;

  const [cloudClient] = useState(() => {
    if (native) return null;
    const owner = auth.getSnapshot().user;
    const valid = () =>
      !!owner &&
      String(owner.id) === userId &&
      auth.getSnapshot().user === owner;
    return createCloudSpaceClient(api, valid);
  });

  const reload = useCallback(() => {
    setLoading(true);
    setError("");
    setRefreshTick((n) => n + 1);
  }, []);

  const change = useCallback((fn: (c: Catalog) => Catalog) => {
    dirtyRef.current = true;
    setCatalog((c) => fn(c));
  }, []);

  useEffect(() => {
    const client = diskClient ?? cloudClient;
    if (!client || !dirtyRef.current || !catalogLoadedRef.current) return;
    dirtyRef.current = false;
    let cancelled = false;
    client.saveCatalog(catalog).catch((err: unknown) => {
      if (cancelled) return;
      const reason = err instanceof Error ? err.message : String(err);
      setWarning(`保存目录失败：${reason || "未知错误"}`);
    });
    return () => {
      cancelled = true;
    };
  }, [diskClient, cloudClient, catalog]);

  useEffect(() => {
    if (!diskClient) return;
    const controller = new AbortController();
    const { signal } = controller;
    const owner = auth.getSnapshot().user;
    const active = () =>
      !!owner &&
      String(owner.id) === userId &&
      auth.getSnapshot().user === owner &&
      !signal.aborted;
    let running = false;
    let pending = false;
    let disposed = false;

    const run = async () => {
      if (disposed || !active()) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      try {
        const result = await diskClient.list(signal);
        if (disposed || !active()) return;
        setReady(true);
        setRoot(result.root);
        setPartial(result.partial);
        if (result.migrationCount > 0) setMigrationCount(result.migrationCount);
        setDiskError("");
        if (!catalogLoadedRef.current) {
          catalogLoadedRef.current = true;
          setCatalog(result.catalog);
        }
        const next = reconcile(diskItemsRef.current, result.items);
        diskItemsRef.current = next;
        setLocalItems(next);
      } catch (err: unknown) {
        if (disposed || !active()) return;
        const reason = err instanceof Error ? err.message : String(err);
        setDiskError(`读取本地资源失败：${reason || "未知错误"}`);
      } finally {
        running = false;
        if (!disposed && active()) {
          setDiskComplete(refreshTick);
          if (pending) {
            pending = false;
            void run();
          }
        }
      }
    };

    const unsubscribe = diskClient.onChange(() => {
      if (disposed || !active()) return;
      void run();
    });

    void run();

    return () => {
      disposed = true;
      unsubscribe();
      controller.abort();
    };
  }, [diskClient, userId, auth, refreshTick]);

  useEffect(() => {
    if (!native || !projectsKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    const owner = auth.getSnapshot().user;
    const active = () =>
      !!owner &&
      String(owner.id) === userId &&
      auth.getSnapshot().user === owner &&
      !signal.aborted;
    let refreshing = false;
    let disposed = false;

    const refresh = async () => {
      if (disposed || !active() || refreshing) return;
      const source = projectsRef.current;
      if (!source) return;
      refreshing = true;
      try {
        const items = await source.list(signal);
        if (disposed || !active()) return;
        setProjectResult((prev) => {
          if (!prev || prev.key !== projectsKey) return prev;
          if (prev.items.length !== items.length)
            return { key: projectsKey, items };
          let changed = false;
          const merged = prev.items.map((old, index) => {
            const next = items[index];
            if (!next || next.id !== old.id || next.path !== old.path) {
              changed = true;
              return next ?? old;
            }
            return old;
          });
          return changed ? { key: projectsKey, items: merged } : prev;
        });
      } catch {
        // 项目刷新失败时保留旧列表，不打断用户操作。
      } finally {
        refreshing = false;
      }
    };

    const onFocus = () => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      void refresh();
    }, 15000);

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
      controller.abort();
    };
  }, [native, projectsKey, userId, auth]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const owner = auth.getSnapshot().user;
    const active = () =>
      !!owner &&
      String(owner.id) === userId &&
      auth.getSnapshot().user === owner &&
      !signal.aborted;
    let disposed = false;
    const warnings: string[] = [];

    const loadCloud = async (): Promise<void> => {
      if (native) {
        try {
          const files = await listFiles(api, signal);
          if (disposed || !active()) return;
          const valid = () =>
            !!owner &&
            String(owner.id) === userId &&
            auth.getSnapshot().user === owner;
          const next = reconcile(
            cloudItemsRef.current,
            files.map((file) => fileResource(api, file, valid)),
          );
          cloudItemsRef.current = next;
          setCloudItems(next);
        } catch {
          if (!disposed && active()) warnings.push("云端资源加载失败");
        }
        return;
      }
      if (!cloudClient) return;
      try {
        const result = await cloudClient.list(signal);
        if (disposed || !active()) return;
        setReady(true);
        catalogLoadedRef.current = true;
        const next = reconcile(cloudItemsRef.current, result.items);
        cloudItemsRef.current = next;
        setCloudItems(next);
        setRoot(result.root);
        setPartial(result.partial);
        setMigrationCount(result.migrationCount);
        if (!dirtyRef.current) setCatalog(result.catalog);
      } catch {
        if (!disposed && active()) warnings.push("云端资源加载失败");
      }
    };

    const loadProjects = async (): Promise<void> => {
      if (!native) return;
      const source = projectsRef.current;
      if (!source) return;
      try {
        const listed = await source.list(signal);
        if (disposed || !active() || projectsRef.current?.key !== projectsKey)
          return;
        setProjectResult({
          key: projectsKey,
          items: listed.filter((r) => r.source === "project"),
        });
      } catch {
        if (!disposed && active()) warnings.push("项目资源加载失败");
      }
    };

    void Promise.all([loadCloud(), loadProjects()]).then(() => {
      if (disposed || !active()) return;
      setError(warnings.join("；"));
      setLoading(false);
    });

    const onRemoved = (event: Event) => {
      const id = (event as CustomEvent<unknown>).detail;
      if (typeof id !== "string") return;
      setCloudItems((prev) =>
        prev.filter((r) => r.id !== `cloud:${id}` && r.cloud?.id !== id),
      );
      reload();
    };
    window.addEventListener(LIBRARY_REMOVED, onRemoved);
    return () => {
      disposed = true;
      controller.abort();
      window.removeEventListener(LIBRARY_REMOVED, onRemoved);
    };
  }, [
    userId,
    projectsKey,
    api,
    auth,
    refreshTick,
    reload,
    native,
    cloudClient,
  ]);

  const addLocal = useCallback(
    async (
      attachment: CloudAttachment,
      page: boolean,
      id?: string,
      version?: string,
      fromChat?: boolean,
    ): Promise<string> => {
      if (cloudClient) {
        const saved = await cloudClient.save(attachment, page, id, version);
        cloudItemsRef.current = [
          saved,
          ...cloudItemsRef.current.filter((x) => x.id !== saved.id),
        ];
        setCloudItems(cloudItemsRef.current);
        return saved.id;
      }
      if (id !== undefined && !id.startsWith("local:"))
        throw new Error("仅支持本机前缀的资源 id");
      if (!native || !diskClient) throw new Error("当前环境不支持本机资源");
      const saved = await diskClient.save(
        attachment,
        page,
        id,
        version,
        fromChat,
      );
      diskItemsRef.current = [
        saved,
        ...diskItemsRef.current.filter((r) => r.id !== saved.id),
      ];
      setLocalItems(diskItemsRef.current);
      return saved.id;
    },
    [native, diskClient, cloudClient],
  );

  const removeLocal = useCallback(
    async (id: string, version?: string): Promise<void> => {
      if (!id.startsWith("local:")) throw new Error("仅支持删除本机资源");
      if (!native || !diskClient) throw new Error("当前环境不支持本机资源");
      const target = diskItemsRef.current.find((r) => r.id === id);
      const v = version ?? target?.version;
      if (!v) throw new Error("缺少本机资源版本信息，无法删除");
      await diskClient.remove(id, v);
      diskItemsRef.current = diskItemsRef.current.filter((r) => r.id !== id);
      setLocalItems(diskItemsRef.current);
      change((c) => {
        const threads = { ...c.threads };
        delete threads[id];
        return {
          ...c,
          stars: c.stars.filter((s) => s !== id),
          recent: c.recent.filter((s) => s !== id),
          spaces: c.spaces.map((s) => ({
            ...s,
            ids: s.ids.filter((x) => x !== id),
          })),
          threads,
        };
      });
    },
    [native, diskClient, change],
  );

  const reveal = useCallback(() => {
    if (!native || !diskClient) return;
    setRevealError("");
    void diskClient.reveal().catch(() => {
      setRevealError("无法打开本机资源目录");
    });
  }, [native, diskClient]);

  const items = useMemo(() => {
    const all = [...cloudItems, ...localItems];
    if (projectResult && projectResult.key === projectsKey)
      all.push(...projectResult.items);
    return all.sort((a, b) => b.updated - a.updated);
  }, [cloudItems, localItems, projectResult, projectsKey]);

  const readyState = ready;

  return useMemo(
    () => ({
      items,
      catalog,
      change,
      loading: loading || diskLoading,
      error: [error, warning, diskError, revealError]
        .filter(Boolean)
        .join("；"),
      reload,
      addLocal,
      removeLocal,
      native,
      ready: readyState,
      root,
      partial,
      migrationCount,
      reveal,
    }),
    [
      items,
      catalog,
      change,
      loading,
      diskLoading,
      error,
      warning,
      diskError,
      revealError,
      reload,
      addLocal,
      removeLocal,
      native,
      readyState,
      root,
      partial,
      migrationCount,
      reveal,
    ],
  );
}
