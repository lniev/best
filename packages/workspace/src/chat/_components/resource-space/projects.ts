import type { ProjectSource, Resource } from "./model";
import { categorize } from "./model";
import type {
  ChatLinkRequest,
  ChatLinkResult,
  CloudAttachment,
  LocalProject,
  ReviewRequest,
  ReviewResult,
} from "@best/contracts";
import {
  cloudAttachmentSchema,
  localAttachmentNameSchema,
} from "@best/contracts";

const textExts = new Set(["md", "txt", "csv", "tsv", "html", "htm"]);
const imageExts = new Set(["png", "jpeg", "jpg", "webp"]);
const maxDirs = 30;
const maxDocs = 250;
const maxDepth = 4;

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

function safeRel(rel: string): boolean {
  if (
    !rel ||
    rel
      .split("/")
      .some(
        (part) =>
          !part ||
          part.startsWith(".") ||
          !localAttachmentNameSchema.safeParse(part).success,
      )
  )
    return false;
  const ext = extOf(rel);
  return textExts.has(ext) || imageExts.has(ext);
}

function safeDir(rel: string): boolean {
  if (rel === "") return true;
  return rel
    .split("/")
    .every(
      (part) =>
        !!part &&
        !part.startsWith(".") &&
        localAttachmentNameSchema.safeParse(part).success,
    );
}

function toResource(
  projectId: string,
  label: string,
  rel: string,
  bridge: {
    review(request: ReviewRequest): Promise<ReviewResult>;
    chatLink(request: ChatLinkRequest): Promise<ChatLinkResult>;
  },
): Resource | undefined {
  const ext = extOf(rel);
  if (!safeRel(rel)) return undefined;
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  const type = imageExts.has(ext) ? "image" : categorize(name);
  return {
    id: `${projectId}:${rel}`,
    name,
    type,
    source: "project",
    updated: 0,
    path: `${label}/${rel}`,
    async read(signal: AbortSignal): Promise<CloudAttachment> {
      signal.throwIfAborted();
      if (imageExts.has(ext)) {
        const seen = await bridge.chatLink({
          op: "inspect",
          href: rel,
          projectId,
        });
        signal.throwIfAborted();
        if (seen.kind !== "image" || seen.path !== rel)
          throw new Error("图像权限已变化");
        const opened = await bridge.chatLink({
          op: "open",
          href: rel,
          projectId,
        });
        signal.throwIfAborted();
        if (
          opened.kind !== "image" ||
          opened.path !== rel ||
          typeof opened.image !== "string"
        )
          throw new Error("图像打开结果无效");
        const parsed = cloudAttachmentSchema.safeParse({
          kind: "image",
          name,
          data: opened.image,
        });
        if (!parsed.success) throw new Error("图像附件校验失败");
        return parsed.data;
      }
      const result = await bridge.review({ op: "file", projectId, path: rel });
      signal.throwIfAborted();
      if (result.op !== "file" || typeof result.content !== "string")
        throw new Error("文档读取失败");
      return { kind: "text", name, text: result.content };
    },
  };
}

export function createProjectSource(
  projects: readonly LocalProject[],
  bridge: {
    review(request: ReviewRequest): Promise<ReviewResult>;
    chatLink(request: ChatLinkRequest): Promise<ChatLinkResult>;
  },
): ProjectSource {
  const authorized = projects.filter((project) => project.authorized);
  const key = JSON.stringify(
    authorized.map(
      (project) => [project.id, project.alias ?? project.name] as const,
    ),
  );
  async function list(signal: AbortSignal): Promise<Resource[]> {
    const out: Resource[] = [];
    async function tree(
      projectId: string,
      label: string,
      rel: string,
      depth: number,
      counters: { dirs: number; docs: number },
    ): Promise<void> {
      signal.throwIfAborted();
      if (counters.docs >= maxDocs || depth > maxDepth || !safeDir(rel)) return;
      if (rel) {
        if (counters.dirs >= maxDirs) return;
        counters.dirs += 1;
      }
      let result: ReviewResult;
      try {
        result = await bridge.review({ op: "tree", projectId, path: rel });
      } catch {
        signal.throwIfAborted();
        return;
      }
      signal.throwIfAborted();
      if (result.op !== "tree") return;
      for (const entry of result.entries) {
        signal.throwIfAborted();
        if (counters.docs >= maxDocs) return;
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.kind === "directory") {
          if (rel === "" && entry.name !== "docs") continue;
          if (counters.dirs < maxDirs && depth < maxDepth && safeDir(child))
            await tree(projectId, label, child, depth + 1, counters);
          continue;
        }
        if (rel === "" && entry.name !== "README.md") continue;
        const resource = toResource(projectId, label, child, bridge);
        if (resource) {
          out.push(resource);
          counters.docs += 1;
        }
      }
    }
    for (const project of authorized) {
      signal.throwIfAborted();
      const label = project.alias ?? project.name;
      await tree(project.id, label, "", 0, { dirs: 0, docs: 0 });
    }
    return out;
  }
  return { key, list };
}
