const code = [
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "vue", "css", "scss",
  "htm", "html", "json", "jsonc", "py", "go", "rs", "sh", "bash", "zsh",
  "java", "sql", "c", "cpp", "h", "toml", "yaml", "yml",
];
const diffs = ["patch", "diff"];
export const sourceAccept = [...code, ...diffs].map(ext => "." + ext).join(",");

// File names only select a text view. The attachment reader still checks the
// actual contents, and neither HTML nor executable attachments are run.
export function sourceKind(name: string) {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  if (diffs.includes(ext)) return "diff";
  if (code.includes(ext)) return "code";
  return undefined;
}
