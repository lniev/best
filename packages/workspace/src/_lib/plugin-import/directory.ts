import {
  PLUGIN_PACKAGE_LIMITS as limits,
  parsePluginManifest,
  parsePluginPage,
  pluginPackageRole,
  PluginPackageError,
  validatePluginPackage,
  type PluginPackageInputFile,
} from "@best/contracts";

export const pluginDirectoryNotice =
  "只选择含 plugin.json 和所需静态资源的单个目录。请先移除链接、程序、凭据和无关文件。浏览器无法核实系统已解析的链接。";

export class PluginImportError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PluginImportError";
    this.code = code;
  }
}

function unsupported() {
  return new PluginImportError(
    "picker",
    "当前环境无法选择目录，请在支持目录选择的浏览器或桌面端重试。",
  );
}

// Only obtain files from the trusted workspace picker. No paths, handles,
// dropped items or externally supplied File arrays cross this boundary.
export function selectDirectory(signal: AbortSignal): Promise<File[] | null> {
  if (signal.aborted) return Promise.resolve(null);
  if (typeof document === "undefined" || typeof File === "undefined")
    throw unsupported();
  const input = document.createElement("input");
  if (!("webkitdirectory" in input) || !("oncancel" in input))
    throw unsupported();
  input.type = "file";
  input.webkitdirectory = true;
  input.multiple = false;
  input.hidden = true;
  return new Promise((resolve, reject) => {
    function cleanup() {
      input.removeEventListener("change", change);
      input.removeEventListener("cancel", cancel);
      signal.removeEventListener("abort", cancel);
      input.value = "";
      input.remove();
    }
    function cancel() {
      cleanup();
      resolve(null);
    }
    function change(event: Event) {
      try {
        if (!event.isTrusted) throw unsupported();
        const files = input.files;
        if (!files?.length) throw new PluginPackageError("missing");
        if (files.length > limits.files) throw new PluginPackageError("files");
        resolve(Array.from(files));
      } catch (error) {
        reject(error);
      } finally {
        cleanup();
      }
    }
    input.addEventListener("change", change);
    input.addEventListener("cancel", cancel);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      document.body.append(input);
      if (typeof input.showPicker === "function") input.showPicker();
      else input.click();
    } catch {
      cleanup();
      reject(unsupported());
    }
  });
}

type Entry = { file: File; size: number };

// File API doesn't provide lstat. Reject anything explicitly marked as a
// link/special entry, and never resolve a name against the local filesystem.
function inspect(files: readonly File[]) {
  if (!files.length || files.length > limits.files)
    throw new PluginPackageError("files");
  let root: string | undefined;
  let total = 0;
  const entries = new Map<string, Entry>();
  const names = new Set<string>();
  const directories = new Map<string, string>();
  for (const file of files) {
    if (
      !(file instanceof File) ||
      ("kind" in file && file.kind !== "file") ||
      ("isFile" in file && file.isFile !== true) ||
      ("isDirectory" in file && file.isDirectory !== false) ||
      ("isSymbolicLink" in file && file.isSymbolicLink !== false) ||
      ("isSymlink" in file && file.isSymlink !== false) ||
      /^(?:inode\/|application\/x-(?:symlink|executable|sharedlib|mach-binary|msdownload))/i.test(
        file.type,
      )
    )
      throw new PluginPackageError("files");
    const relative = file.webkitRelativePath;
    const slash = relative?.indexOf("/");
    if (!(slash > 0)) throw new PluginPackageError("path");
    const folder = relative.slice(0, slash);
    root ??= folder;
    if (
      root !== folder ||
      folder !== folder.trim() ||
      folder.startsWith(".") ||
      folder.length > 255 ||
      /[\\:%\p{Cc}\p{Cf}\p{Cs}]/u.test(folder)
    ) {
      throw new PluginImportError(
        "root",
        "请只选择一个普通目录，确保 plugin.json 位于该目录根层。",
      );
    }
    const path = relative.slice(slash + 1);
    const role = pluginPackageRole(path);
    if (path.split("/").at(-1) !== file.name)
      throw new PluginPackageError("path");
    const key = path.toLowerCase();
    if (names.has(key) || directories.has(key))
      throw new PluginPackageError("duplicate");
    names.add(key);
    // Check aliases and file/directory collisions before reading any content.
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
      const dir = path.slice(0, i);
      const lower = dir.toLowerCase();
      if (
        names.has(lower) ||
        (directories.has(lower) && directories.get(lower) !== dir)
      )
        throw new PluginPackageError("duplicate");
      directories.set(lower, dir);
    }
    const size = file.size;
    total += size;
    if (
      !Number.isSafeInteger(size) ||
      size <= 0 ||
      size > (role === "manifest" ? limits.manifestBytes : limits.fileBytes) ||
      total > limits.totalBytes
    )
      throw new PluginPackageError("size");
    entries.set(path, { file, size });
  }
  return entries;
}

export async function readDirectory(
  files: readonly File[],
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const entries = inspect(files);
  const input: PluginPackageInputFile[] = [];
  async function read(path: string) {
    signal.throwIfAborted();
    const entry = entries.get(path);
    if (!entry) throw new PluginPackageError("missing");
    const { file, size } = entry;
    const buffer = await file.slice(0, size + 1).arrayBuffer();
    signal.throwIfAborted();
    if (buffer.byteLength !== size || file.size !== size)
      throw new PluginPackageError("integrity");
    const bytes = new Uint8Array(buffer).slice();
    input.push({ kind: "file", path, size, bytes });
    return bytes;
  }

  const manifest = parsePluginManifest(await read("plugin.json"));
  const pages = new Set<string>();
  const assets = new Set<string>();
  if (manifest.icon) assets.add(manifest.icon);
  for (const view of manifest.views) {
    if (view.kind === "page" && view.source.type === "bundle")
      pages.add(view.source.path);
  }
  for (const path of pages) {
    const page = parsePluginPage(path, await read(path));
    for (const item of [...page.scripts, ...page.styles]) {
      if ("path" in item) assets.add(item.path);
    }
    for (const image of page.images) assets.add(image);
  }
  // Reject missing or unrelated items before reading any script, style or image.
  for (const path of assets)
    if (!entries.has(path)) throw new PluginPackageError("missing");
  if (entries.size !== 1 + pages.size + assets.size)
    throw new PluginPackageError("unused");
  for (const path of assets) await read(path);
  signal.throwIfAborted();
  return validatePluginPackage(input);
}
