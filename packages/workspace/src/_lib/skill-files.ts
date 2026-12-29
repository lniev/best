import {
  SKILL_LIMITS,
  SKILL_PACKAGE_LIMITS as limits,
  skillReferencePathSchema,
  skillSlugSchema,
  type SkillImportPreview,
} from "@best/contracts";
import type { SkillImportErrorCode } from "@best/contracts/skill-package";

type Selection = FileList | readonly File[];
export type SkillSelection =
  { directory: Selection } | { files: Selection; references?: Selection };

type FilePreview =
  | ({ ok: true; manifest: boolean } & SkillImportPreview)
  | { ok: false; message: string };

const errors: Record<SkillImportErrorCode, string> = {
  "invalid-files":
    "请只选择 SKILL.md、可选的 best.json 和 references/ 下的非空 .md 或 .txt 文本。路径不能重复，文件名请用小写字母或数字开头，仅可另加短横线和下划线。",
  "invalid-front-matter": `请检查 SKILL.md 开头的 YAML（最多 ${limits.frontMatterBytes} 字节）。仅支持 name、description 和 metadata 下的 display-name、version 字符串，name 须为有效技能标识。`,
  "invalid-description": `description 不能为空，最多 ${SKILL_LIMITS.description} 个字符。`,
  "invalid-instructions": `请在 YAML 后提供非空指令，最多 ${SKILL_LIMITS.instructions} 个字符。`,
  "invalid-manifest": `best.json 只支持 schemaVersion 为 1 和 requires、optional 两组带主版本的工具标识。不可重复，合计最多 ${limits.dependencies} 个。`,
  "invalid-skill": "技能内容不符合要求，请检查后重新选择。",
  "sensitive-content": "文件疑似包含凭据或身份信息，请移除后重新选择。",
};

const invalid = { ok: false, message: errors["invalid-files"] } as const;
const tooLarge = {
  ok: false,
  message: `技能包最多 ${limits.packageBytes / 1024} KiB，best.json 最多 ${limits.manifestBytes} 字节。引用最多 ${limits.references} 份，每份最多 ${limits.referenceBytes} 字节，合计最多 ${limits.referencesBytes} 字节。`,
} as const;

// Only consume browser-supplied File objects. Never resolve a local path or
// follow a link in Markdown. Validate the entire selection before reading it.
export async function previewSkillFiles(
  selection: SkillSelection,
  signal?: AbortSignal,
): Promise<FilePreview> {
  const directory = "directory" in selection;
  const files = directory ? selection.directory : selection.files;
  const references = directory ? [] : (selection.references ?? []);
  if (
    files.length + references.length > limits.references + 2 ||
    references.length > limits.references
  )
    return tooLarge;
  const entries = new Map<string, File>();
  let root: string | undefined;
  let total = 0;
  let referenceBytes = 0;
  let referenceCount = 0;
  for (const [index, file] of [...files, ...references].entries()) {
    if (!file.name || /[\\/]/.test(file.name)) return invalid;
    let path = file.name;
    if (directory) {
      const relative = file.webkitRelativePath;
      const separator = relative?.indexOf("/");
      if (!(separator > 0)) return invalid;
      const folder = relative.slice(0, separator);
      root ??= folder;
      if (folder !== root || skillSlugSchema.safeParse(folder).data !== folder)
        return invalid;
      path = relative.slice(separator + 1);
      if (path.split("/").at(-1) !== file.name) return invalid;
    } else {
      if (file.webkitRelativePath) return invalid;
      // The separate references picker explicitly assigns this virtual prefix.
      if (index >= files.length) path = "references/" + file.name;
    }
    if (entries.has(path) || !Number.isSafeInteger(file.size) || file.size <= 0)
      return invalid;
    total += file.size;
    if (total > limits.packageBytes) return tooLarge;
    if (path === "best.json") {
      if (file.size > limits.manifestBytes) return tooLarge;
    } else if (path !== "SKILL.md") {
      if (!skillReferencePathSchema.safeParse(path).success) return invalid;
      referenceCount++;
      referenceBytes += file.size;
      if (
        referenceCount > limits.references ||
        file.size > limits.referenceBytes ||
        referenceBytes > limits.referencesBytes
      )
        return tooLarge;
    }
    entries.set(path, file);
  }
  if (!entries.has("SKILL.md")) return invalid;

  const input = [];
  // Keep BOM and line endings intact for the package parser and reference text.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    for (const [path, file] of entries) {
      signal?.throwIfAborted();
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength !== file.size) return invalid;
      input.push({ path, content: decoder.decode(bytes) });
    }
  } catch {
    return {
      ok: false,
      message: "无法读取文件，请检查读取权限和 UTF-8 编码后重新选择。",
    };
  }

  signal?.throwIfAborted();
  const { previewSkillPackage } = await import("@best/contracts/skill-package");
  signal?.throwIfAborted();
  const result = previewSkillPackage({ files: input });
  if (!result.ok) return { ok: false, message: errors[result.code] };
  if (directory && root !== result.value.draft.slug)
    return {
      ok: false,
      message: "技能文件夹名须与 SKILL.md 中的 name 完全一致。",
    };
  return { ok: true, ...result.value, manifest: entries.has("best.json") };
}
