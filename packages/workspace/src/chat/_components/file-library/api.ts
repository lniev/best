import type { AuthClient } from "@best/auth-client";
import {
  cloudAttachmentsSchema,
  type CloudAttachment,
  type CloudFileList,
} from "@best/contracts";
import type { GeneratedApi } from "../../../api";
export { LIBRARY_REMOVED } from "../../_lib/library-attachments";

export type CloudFile = CloudFileList["list"][number];
export type FileSummary = Pick<
  CloudFile,
  "id" | "name" | "kind" | "sizeBytes"
>;
export type AuthOwner = ReturnType<AuthClient["getSnapshot"]>;

export const FRIENDLY_ERROR = "操作失败，请稍后重试。";
export const MATCH_ERROR = "文件内容与列表不一致，已拒绝下载。";

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024)
    return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

export function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function kindLabel(kind: CloudFile["kind"]) {
  return kind === "image" ? "图片" : "文本";
}

export function matchesFile(
  file: FileSummary,
  attachment: unknown,
): attachment is CloudAttachment {
  const parsed = cloudAttachmentsSchema.safeParse([attachment]);
  if (!parsed.success) return false;
  const [item] = parsed.data;
  return item.kind === file.kind && item.name === file.name;
}

export function decodeDataUrl(data: string) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(data);
  if (!match) throw new Error(FRIENDLY_ERROR);
  const binary = atob(data.slice(data.indexOf(",") + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: match[1] });
}

export type SaveBridge = { save(id: string): Promise<boolean> };

export function nativeSaver(): SaveBridge | undefined {
  const bridge = (window as unknown as { bestCloudFiles?: SaveBridge })
    .bestCloudFiles;
  return bridge && typeof bridge.save === "function" ? bridge : undefined;
}

const BASE = () => ({ baseUrl: window.location.origin });

export async function saveLibraryFile(
  file: FileSummary,
  api: Pick<GeneratedApi, "getCloudFile">,
  signal: AbortSignal,
  authorized: () => boolean,
): Promise<boolean> {
  if (signal.aborted || !authorized()) return false;
  const saver = nativeSaver();
  if (saver) return saver.save(file.id);
  const attachment = await api.getCloudFile(file.id, {
    ...BASE(),
    signal,
  });
  if (signal.aborted || !authorized()) return false;
  if (!matchesFile(file, attachment)) throw new Error(MATCH_ERROR);
  const blob =
    attachment.kind === "image"
      ? decodeDataUrl(attachment.data)
      : new Blob([attachment.text], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    if (signal.aborted || !authorized()) return false;
    const link = document.createElement("a");
    link.href = url;
    link.download = file.name;
    link.rel = "noopener";
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return true;
}
