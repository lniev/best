import type {
  CloudAttachment,
  ResourceBridge,
  ResourceCatalog,
  ResourceLocalRow,
  ResourceReply,
  ResourceRequest,
  ResourceSnapshot,
} from "@best/contracts";
import { resourceCatalogSchema, resourceLocalRowSchema } from "@best/contracts";
import { categorize, type Resource } from "./model";

declare global {
  interface Window {
    bestResourceSpace?: ResourceBridge;
  }
}

export function nativeBridge(): ResourceBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return window.bestResourceSpace;
}

const EMPTY_CATALOG: ResourceCatalog = {
  spaces: [],
  rules: [],
  stars: [],
  recent: [],
  threads: {},
};
const DB_PREFIX = "best:resources:";
const CATALOG_PREFIX = "best:resource-catalog:";
const STORE = "local";

function fail(message: string): never {
  throw new Error(message);
}

function deriveName(item: { name: string; page: boolean }): string {
  return item.page ? item.name.replace(/\.md$/i, "") : item.name;
}

function toResource(
  root: string,
  item: ResourceSnapshot["items"][number],
  bridge: ResourceBridge,
  userId: number,
): Resource {
  return {
    id: item.id,
    name: deriveName(item),
    type: item.page ? "page" : categorize(item.name),
    source: "local",
    path: `${root}/${item.relative}`,
    updated: item.updated,
    size: item.size,
    page: item.page,
    version: item.version,
    read: async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const reply = await bridge.request(userId, { op: "read", id: item.id });
      signal.throwIfAborted();
      if (reply.op !== "read") fail("读取资源失败：返回类型不匹配");
      return reply.attachment;
    },
  };
}

function openLegacy(userId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_PREFIX + userId, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE))
        db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onerror = () => reject(new Error("打开本地旧数据失败"));
    req.onsuccess = () => resolve(req.result);
  });
}

function readKeys(db: IDBDatabase): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAllKeys();
    req.onerror = () => reject(new Error("读取本地旧数据键失败"));
    req.onsuccess = () => resolve(req.result.map(String));
  });
}

function readRow(db: IDBDatabase, key: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).get(key);
    req.onerror = () => reject(new Error("读取本地旧数据失败"));
    req.onsuccess = () => resolve(req.result);
  });
}

function readLegacyCatalog(userId: string): ResourceCatalog {
  const raw = localStorage.getItem(CATALOG_PREFIX + userId);
  if (raw === null) return EMPTY_CATALOG;
  try {
    return resourceCatalogSchema.parse(JSON.parse(raw));
  } catch {
    fail("解析本地旧目录失败，已保留原始数据");
  }
}

export function createDiskClient(bridge: ResourceBridge, userId: string) {
  const uid = Number(userId);
  if (!Number.isFinite(uid)) fail("无效的用户标识");
  let queue: Promise<unknown> = Promise.resolve();
  let revision: number | undefined;
  let initialized = false;
  let cachedRoot: string | undefined;

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const request = async (req: ResourceRequest): Promise<ResourceReply> => {
    try {
      return await bridge.request(uid, req);
    } catch (e) {
      fail(e instanceof Error ? `操作失败：${e.message}` : "操作失败");
    }
  };

  const listOnce = async (signal: AbortSignal): Promise<ResourceSnapshot> => {
    signal.throwIfAborted();
    const reply = await request({ op: "list" });
    signal.throwIfAborted();
    if (reply.op !== "list") fail("获取资源列表失败：返回类型不匹配");
    return reply.snapshot;
  };

  const migrate = async (signal: AbortSignal): Promise<number> => {
    signal.throwIfAborted();
    const db = await openLegacy(userId);
    try {
      const keys = await readKeys(db);
      signal.throwIfAborted();
      let count = 0;
      for (const key of keys) {
        signal.throwIfAborted();
        const raw = await readRow(db, key);
        signal.throwIfAborted();
        let row: ResourceLocalRow;
        try {
          row = resourceLocalRowSchema.parse(raw);
        } catch {
          fail("解析本地旧数据失败，已保留原始数据");
        }
        if (row.id !== key) fail("本地旧数据键与记录不一致，已保留原始数据");
        const reply = await request({ op: "migrate", row });
        if (reply.op !== "ok")
          fail(`迁移在第 ${count + 1} 项中断，已保留旧版数据。刷新后可继续。`);
        count += 1;
      }
      const catalog = readLegacyCatalog(userId);
      signal.throwIfAborted();
      const finish = await request({ op: "finish", catalog });
      if (finish.op !== "ok") fail("完成迁移失败：返回类型不匹配");
      return count;
    } finally {
      db.close();
    }
  };

  const ensureInit = async (
    signal: AbortSignal,
  ): Promise<{ snapshot: ResourceSnapshot; migrationCount: number }> => {
    let snapshot = await listOnce(signal);
    let migrationCount = 0;
    if (!snapshot.migrated) {
      migrationCount = await migrate(signal);
      snapshot = await listOnce(signal);
      if (!snapshot.migrated) fail("迁移未完成，请重试");
    }
    initialized = true;
    cachedRoot = snapshot.root;
    if (revision === undefined) revision = snapshot.revision;
    return { snapshot, migrationCount };
  };

  return {
    list(signal: AbortSignal) {
      return enqueue(async () => {
        const { snapshot, migrationCount } = await ensureInit(signal);
        return {
          items: snapshot.items.map((item) =>
            toResource(snapshot.root, item, bridge, uid),
          ),
          root: snapshot.root,
          catalog: snapshot.catalog,
          partial: snapshot.partial,
          migrationCount,
        };
      });
    },

    onChange(cb: () => void): () => void {
      return bridge.onChange(cb);
    },

    save(
      attachment: CloudAttachment,
      page: boolean,
      id?: string,
      version?: string,
      fromChat?: boolean,
    ) {
      return enqueue(async () => {
        if (!initialized) fail("请先加载资源列表");
        if (id !== undefined && version === undefined)
          fail("缺少版本信息，无法保存");
        const req: ResourceRequest = {
          op: "save",
          attachment,
          page,
          id,
          version,
          fromChat,
        };
        const reply = await request(req);
        if (reply.op !== "save") fail("保存失败：返回类型不匹配");
        if (cachedRoot === undefined) fail("请先加载资源列表");
        return toResource(cachedRoot, reply.item, bridge, uid);
      });
    },

    remove(id: string, version: string) {
      return enqueue(async () => {
        if (!initialized) fail("请先加载资源列表");
        if (!version) fail("缺少版本信息，无法删除");
        const reply = await request({ op: "remove", id, version });
        if (reply.op !== "ok") fail("删除失败：返回类型不匹配");
      });
    },

    saveCatalog(next: ResourceCatalog) {
      return enqueue(async () => {
        if (!initialized || revision === undefined) fail("请先加载资源列表");
        const reply = await request({ op: "catalog", catalog: next, revision });
        if (reply.op !== "catalog") fail("保存目录失败：返回类型不匹配");
        revision = reply.revision;
      });
    },

    reveal() {
      return request({ op: "reveal" }).then((reply) => {
        if (reply.op !== "ok") fail("打开目录失败：返回类型不匹配");
      });
    },
  };
}
