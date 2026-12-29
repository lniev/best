import type { CloudAttachment } from "@best/contracts";

export const LIBRARY_REMOVED = "best:cloud-file-removed";

// Associate uploaded library files with their attachment instance without
// storing any attachment content or user state in module scope.
const fileIds = new WeakMap<CloudAttachment, string>();

export function markLibraryAttachment(
  item: CloudAttachment,
  id: string,
): CloudAttachment {
  fileIds.set(item, id);
  return item;
}

export function copyAttachment(item: CloudAttachment): CloudAttachment {
  const copy = { ...item };
  const id = fileIds.get(item);
  if (id !== undefined) fileIds.set(copy, id);
  return copy;
}

export function attachmentPayload(items: readonly CloudAttachment[]): {
  attachments?: CloudAttachment[];
  fileRefs?: { fileId: string; index: number }[];
} {
  const attachments: CloudAttachment[] = [];
  const fileRefs: { fileId: string; index: number }[] = [];
  items.forEach((item, index) => {
    const fileId = fileIds.get(item);
    if (fileId !== undefined) fileRefs.push({ fileId, index });
    else attachments.push({ ...item });
  });
  return {
    ...(attachments.length && { attachments }),
    ...(fileRefs.length && { fileRefs }),
  };
}

export function libraryAttachmentId(
  item: CloudAttachment,
): string | undefined {
  return fileIds.get(item);
}

export function withoutLibraryFile(
  items: CloudAttachment[] | undefined,
  fileId: string,
): CloudAttachment[] | undefined {
  if (!items?.length) return undefined;
  const next = items.filter((item) => fileIds.get(item) !== fileId);
  if (next.length === items.length) return items;
  return next.length ? next : undefined;
}
