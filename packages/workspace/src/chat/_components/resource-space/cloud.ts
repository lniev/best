import {
  cloudSpaceStateSchema,
  type CloudSpaceState,
  type CloudFile,
  type CloudPageRef,
  type ResourceCatalog,
  type CloudAttachment,
} from "@best/contracts";
import type { GeneratedApi } from "../../../api";
import { matchesFile } from "../file-library/api";
import { markLibraryAttachment } from "../../_lib/library-attachments";
import { categorize, type Resource } from "./model";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAGE_PREFIX = "page:";
const CLOUD_PREFIX = "cloud:";

function opts(signal?: AbortSignal) {
  return { baseUrl: window.location.origin, signal, replay: false as const };
}

function assertValid(valid: () => boolean): void {
  if (!valid()) throw new Error("登录状态已失效，请重新登录");
}

function stripMd(name: string): string {
  return name.replace(/\.md$/i, "");
}

function attachmentSize(attachment: CloudAttachment): number {
  if (attachment.kind === "text") {
    return new TextEncoder().encode(attachment.text).length;
  }
  const comma = attachment.data.indexOf(",");
  const b64 = comma >= 0 ? attachment.data.slice(comma + 1) : attachment.data;
  try {
    return atob(b64).length;
  } catch {
    return 0;
  }
}

export async function listFiles(
  api: GeneratedApi,
  signal: AbortSignal,
): Promise<CloudFile[]> {
  const out: CloudFile[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const res = await api.listCloudFiles(
      cursor ? { cursor } : {},
      opts(signal),
    );
    out.push(...res.list);
    if (!res.nextCursor) break;
    if (seen.has(res.nextCursor)) break;
    seen.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  return out;
}

export function fileResource(
  api: GeneratedApi,
  file: CloudFile,
  valid: () => boolean,
): Resource {
  return {
    id: CLOUD_PREFIX + file.id,
    name: file.name,
    updated: Date.parse(file.lastUsedAt || file.createdAt) || 0,
    size: file.sizeBytes,
    cloud: file,
    type: categorize(file.name, file.kind),
    source: "cloud",
    path: "云端/" + file.name,
    async read(signal: AbortSignal): Promise<CloudAttachment> {
      assertValid(valid);
      const attachment = await api.getCloudFile(file.id, opts(signal));
      assertValid(valid);
      if (!matchesFile(file, attachment))
        throw new Error("文件内容与记录不匹配");
      return markLibraryAttachment(attachment, file.id);
    },
  };
}

function pageResource(
  api: GeneratedApi,
  file: CloudFile,
  ref: CloudPageRef,
  valid: () => boolean,
): Resource {
  const base = fileResource(api, file, valid);
  return {
    ...base,
    id: PAGE_PREFIX + ref.id,
    name: stripMd(file.name),
    page: true,
    version: String(ref.revision),
    type: "page",
  };
}

export function createCloudSpaceClient(
  api: GeneratedApi,
  valid: () => boolean,
) {
  let queue: Promise<unknown> = Promise.resolve();
  let expectedRevision: number | undefined;

  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readState(signal: AbortSignal): Promise<CloudSpaceState> {
    assertValid(valid);
    const raw = await api.getCloudSpace(opts(signal));
    assertValid(valid);
    return cloudSpaceStateSchema.parse(raw);
  }

  return {
    async list(signal: AbortSignal): Promise<{
      items: Resource[];
      catalog: ResourceCatalog;
      root: string;
      partial: boolean;
      migrationCount: number;
    }> {
      return serialize(async () => {
        assertValid(valid);
        const [state, files] = await Promise.all([
          readState(signal),
          listFiles(api, signal),
        ]);
        assertValid(valid);
        expectedRevision = state.revision;
        const byId = new Map(files.map((f) => [f.id, f]));
        const pageFileIds = new Set<string>();
        const items: Resource[] = [];
        for (const ref of state.pages) {
          const file = byId.get(ref.fileId);
          if (!file) continue;
          pageFileIds.add(file.id);
          items.push(pageResource(api, file, ref, valid));
        }
        for (const file of files) {
          if (pageFileIds.has(file.id)) continue;
          items.push(fileResource(api, file, valid));
        }
        return {
          items,
          catalog: state.catalog,
          root: "",
          partial: false,
          migrationCount: 0,
        };
      });
    },

    async save(
      attachment: CloudAttachment,
      page: boolean,
      id?: string,
      version?: string,
    ): Promise<Resource> {
      return serialize(async () => {
        assertValid(valid);
        if (page) {
          let pageId: string;
          let revision: number;
          if (!id) {
            if (version !== undefined && version !== "0")
              throw new Error("新建页面版本无效");
            pageId = crypto.randomUUID();
            revision = 0;
          } else {
            const stripped = id.startsWith(PAGE_PREFIX)
              ? id.slice(PAGE_PREFIX.length)
              : id;
            if (!UUID_RE.test(stripped)) throw new Error("页面标识无效");
            const v = Number(version);
            if (!Number.isInteger(v) || v <= 0) throw new Error("页面版本无效");
            pageId = stripped;
            revision = v;
          }
          const ref = await api.saveCloudPage(
            { id: pageId, revision, attachment },
            opts(),
          );
          assertValid(valid);
          const now = new Date().toISOString();
          const file: CloudFile = {
            id: ref.fileId,
            name: attachment.name,
            kind: attachment.kind === "image" ? "image" : "text",
            createdAt: now,
            lastUsedAt: now,
            sizeBytes: attachmentSize(attachment),
          };
          return pageResource(api, file, ref, valid);
        }
        const ref = await api.uploadCloudResource(attachment, opts());
        assertValid(valid);
        const now = new Date().toISOString();
        const file: CloudFile = {
          id: ref.fileId,
          name: attachment.name,
          kind: attachment.kind === "image" ? "image" : "text",
          createdAt: now,
          lastUsedAt: now,
          sizeBytes: attachmentSize(attachment),
        };
        return fileResource(api, file, valid);
      });
    },

    async saveCatalog(next: ResourceCatalog): Promise<void> {
      return serialize(async () => {
        assertValid(valid);
        if (expectedRevision === undefined)
          throw new Error("目录尚未加载，请刷新后重试");
        const body = { catalog: next, revision: expectedRevision };
        try {
          const res = await api.saveCloudCatalog(body, opts());
          assertValid(valid);
          const ack = res as { revision?: number };
          if (typeof ack.revision === "number") expectedRevision = ack.revision;
          else expectedRevision = expectedRevision + 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (/conflict|revision|409/i.test(msg))
            throw new Error("目录已变化，请刷新后重试");
          throw err;
        }
      });
    },
  };
}
