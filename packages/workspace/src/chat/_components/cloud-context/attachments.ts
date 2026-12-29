/// <reference lib="dom" />
import type { LocalContext } from "@best/contracts";
export type BrowserAttachment = Extract<
  LocalContext,
  { kind: "text" | "image" }
>;
import { localAttachmentNameSchema } from "@best/contracts";
import { imageSize } from "image-size";

const MIB = 1024 * 1024;
export const MAX_ITEMS = 10;
const MAX_IMAGE = 4 * MIB;
const MAX_TEXT = 32768;

// The browser only exposes names and bytes, never stat/link counts. Block
// shortcut formats here in addition to the shared credential-name policy.
export function safeBrowserName(name: string) {
  return (
    localAttachmentNameSchema.safeParse(name).success &&
    !/\.(?:lnk|url|webloc|alias|desktop|symlink)$/i.test(name)
  );
}

export function label(item: LocalContext) {
  if (item.kind === "selection")
    return (
      item.path +
      " · L" +
      item.startLine +
      (item.startLine === item.endLine ? "" : "–" + item.endLine)
    );
  if (item.kind === "directory") return item.path + "/";
  return "path" in item ? item.path : item.name;
}

function decodedByteLength(data: string) {
  const length = data.length - data.indexOf(",") - 1;
  return (
    Math.floor((length * 3) / 4) -
    (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0)
  );
}

export function attachmentIssue(
  items: LocalContext[],
  images: boolean,
): string | undefined {
  if (items.length > MAX_ITEMS) return "每条消息最多添加 10 项上下文。";
  let text = 0;
  let size = 0;
  for (const item of items) {
    if (item.kind === "image") {
      if (!images) return "当前 Agent 或模型不支持图片。请切换模型或移除图片。";
      const bytes = decodedByteLength(item.data);
      if (bytes > MAX_IMAGE) return "每张图片不能超过 4 MiB。";
      size += bytes;
    } else if ("text" in item) {
      if (item.text.length > MAX_TEXT)
        return "单份文本或选区不能超过 32768 个字符。";
      text += item.text.length;
    }
  }
  if (size > 8 * MIB) return "图片合计不能超过 8 MiB。";
  if (text > 60000) return "文本附件与选区合计不能超过 60000 个字符。";
}

// Adapted from Orca 1.4.214 shared/native-chat/input/composer/
// native-chat-clipboard-event.ts. MIT, desktop/third-party/orca-LICENSE.txt.
// Read the browser File during the event. Finder may also supply an absolute
// path as text/plain; it must not appear in the draft.
export function transferredFiles(data: DataTransfer) {
  const files = Array.from(data.files);
  if (files.length) return files;
  return Array.from(data.items).flatMap((item) => {
    if (item.kind !== "file") return [];
    const file = item.getAsFile();
    return file ? [file] : [];
  });
}

function imageMime(bytes: Uint8Array) {
  if (
    bytes.length >= 8 &&
    [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)
  )
    return "image/png";
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255)
    return "image/jpeg";
  if (
    bytes.length >= 12 &&
    String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP"
  )
    return "image/webp";
}

async function readImage(file: File, mime: string) {
  const blob = file.slice(0, file.size, mime);
  // Apply the host's pixel limit before decoding for the thumbnail. A small
  // compressed image can still require far more memory than its file size.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let dimensions;
  try {
    dimensions = imageSize(bytes);
  } catch {
    throw new Error("图片无法解码。");
  }
  if (
    !dimensions.width ||
    !dimensions.height ||
    dimensions.width * dimensions.height > 24000000
  )
    throw new Error("请使用不超过 2400 万像素的图片。");
  try {
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: 1,
      resizeHeight: 1,
    });
    bitmap.close();
  } catch {
    throw new Error("图片无法解码。");
  }
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("图片读取失败。"));
    reader.readAsDataURL(blob);
  });
}

export async function readAttachment(
  file: File,
  images: boolean,
): Promise<BrowserAttachment> {
  const name = file.name || "截图";
  if (!safeBrowserName(name))
    throw new Error("不支持隐藏文件、凭据、快捷方式或无效文件名。");
  if (!file.size) throw new Error("不支持空文件和文件夹。");
  if (file.size > MAX_IMAGE)
    throw new Error("附件过大，图片上限 4 MiB，文本上限 32768 个字符。");
  const mime = imageMime(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
  if (mime) {
    if (!images) throw new Error("当前 Agent 或模型不支持图片。");
    return { kind: "image", name, data: await readImage(file, mime) };
  }
  if (
    file.type.startsWith("image/") ||
    /\.(png|webp|jpe?g|gif|heic|svg|bmp|tiff?)$/i.test(name)
  )
    throw new Error("仅支持有效的 PNG、JPEG 和 WebP 图片。");
  if (file.size > 3 * MAX_TEXT + 3)
    throw new Error("文本附件超过 32768 个字符。");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      await file.arrayBuffer(),
    );
  } catch {
    throw new Error("仅支持 UTF-8 文本及 PNG、JPEG 和 WebP 图片。");
  }
  if (!text || text.length > MAX_TEXT)
    throw new Error("文本附件须包含 1 至 32768 个字符。");
  if (
    /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(
      text.replace(/\r\n|[\t\n]/g, ""),
    )
  )
    throw new Error("仅支持 UTF-8 纯文本。");
  return { kind: "text", name, text };
}
