import { safeBrowserName, type BrowserAttachment } from "./attachments";

type Entry = { path: string; kind: "directory" | "file"; lowerPath: string };

const MAX_PATHS = 20_000;
const fold = (s: string) => s.normalize().toLowerCase();

// Browser-side adaptation of Orca 1.4.214 shared/quick-open/
// quick-open-path-search.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// A filename or stem hit beats a parent folder; gaps cost more than prefixes.
function scorePath(query: string, path: string) {
  const filename = path.slice(path.lastIndexOf("/") + 1);
  let score = 0;
  let previous = -1;
  for (const char of query) {
    const index = path.indexOf(char, previous + 1);
    if (index < 0) return Infinity;
    if (previous >= 0) score += index - previous - 1;
    if (index === 0 || "/._-".includes(path[index - 1])) score -= 5;
    previous = index + char.length - 1;
  }
  if (filename.includes(query)) {
    score -= 100;
    if (filename === query || filename.startsWith(query + ".")) score -= 100;
    else if (filename.startsWith(query)) score -= 50;
  }
  return score;
}

// Index browser-provided relative names only. File bodies are read on explicit
// selection; neither the directory listing nor a native file path is submitted.
export function indexFolder(items: ArrayLike<File>) {
  const entries = new Map<string, Entry>();
  const files = new Map<string, File>();
  let root = "";
  let truncated = false;
  function add(path: string, kind: Entry["kind"]) {
    if (!entries.has(path))
      entries.set(path, { path, kind, lowerPath: fold(path) });
  }
  for (let i = 0; i < items.length; i++) {
    if (i >= MAX_PATHS || entries.size >= MAX_PATHS) {
      truncated = true;
      break;
    }
    const file = items[i];
    const path = file.webkitRelativePath;
    if (!path || path.length > 1024) continue;
    const parts = path.split("/");
    if (
      parts.length < 2 ||
      parts.length > 24 ||
      parts.at(-1) !== file.name ||
      parts.some((part) => !safeBrowserName(part))
    )
      continue;
    if (root && root !== parts[0]) continue;
    root = parts[0];
    for (let depth = 1; depth < parts.length; depth++)
      add(parts.slice(0, depth).join("/"), "directory");
    add(path, "file");
    files.set(path, file);
  }
  return {
    root,
    files,
    truncated,
    search(query: string) {
      const needle = fold(query.replace(/\/$/, ""));
      const rows = Array.from(entries.values(), (entry) => ({
        entry,
        score: scorePath(needle, entry.lowerPath),
      }))
        .filter((r) => Number.isFinite(r.score))
        .sort(
          (a, b) =>
            a.score - b.score || a.entry.path.length - b.entry.path.length,
        );
      return rows
        .slice(0, 20)
        .map(({ entry: { path, kind } }) => ({ path, kind }));
    },
  };
}

export function directoryReference(path: string): BrowserAttachment {
  return {
    kind: "text",
    name: path.split("/").at(-1)!,
    text: "目录路径：" + path + "/",
  };
}
export function fileReference(
  path: string,
  item: BrowserAttachment,
): BrowserAttachment {
  if (item.kind === "image") return item;
  return { ...item, text: "文件路径：" + path + "\n" + item.text };
}
