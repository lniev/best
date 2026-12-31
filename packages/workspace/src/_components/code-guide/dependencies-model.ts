import type { CodeGuide } from "@best/contracts";

export type Relation = {
  target: string;
  kind: "import" | "export" | "dynamic" | "require" | "type";
  line: number;
  oldLine?: number;
  status: "added" | "removed" | "same" | "unknown";
  oldOnly?: boolean;
  destination?: number;
};

export type ModuleView = {
  index: number;
  path: string;
  incoming: number[];
  relations: Relation[];
  partial: boolean;
  baseline?: "turn" | "git";
};

type Analysis = NonNullable<CodeGuide["analysis"]>;
type Source = Analysis["sources"][number];
type ImportItem = Source["imports"][number];
type GuideFile = CodeGuide["steps"][number]["files"][number];
type Baseline = NonNullable<Source["before"]>["source"];
type Location = { step: number; file: number; note: number; line: number; before: boolean };

const TS_EXT = [".ts", ".tsx", ".mts", ".cts"];
const JS_TO_TS: [string, string][] = [
  [".js", ".ts"],
  [".jsx", ".tsx"],
  [".mjs", ".mts"],
  [".cjs", ".cts"],
];
const OMIT_SUFFIXES = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]
  .flatMap((e) => [e, "/index" + e]);

function normalizePath(path: string): string | undefined {
  const out: string[] = [];
  for (const part of path.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!out.length) return undefined;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function dirOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/** 将相对 target 展开为候选路径（含 .js→.ts、省略后缀、目录 index）。 */
function candidatePaths(fromPath: string, target: string): string[] | undefined {
  const relative =
    target === "." || target === ".." || target.startsWith("./") || target.startsWith("../");
  if (!relative) return undefined;
  const full = normalizePath(dirOf(fromPath) + "/" + target);
  if (!full) return undefined;
  const last = full.slice(full.lastIndexOf("/") + 1);
  if (TS_EXT.some((e) => last.endsWith(e))) return [full];
  const js = JS_TO_TS.find(([e]) => last.endsWith(e));
  if (js) {
    const base = full.slice(0, -js[0].length);
    if (js[0] === ".js") return [full, base + ".ts", base + ".tsx"];
    return [full, base + js[1]];
  }
  const out = [full];
  for (const suffix of OMIT_SUFFIXES) {
    if (normalizePath(full + suffix) !== undefined) out.push(full + suffix);
  }
  return out;
}

function resolveTarget(
  fromPath: string,
  target: string,
  known: ReadonlyMap<string, number>,
): number | undefined {
  const paths = candidatePaths(fromPath, target);
  if (!paths) return undefined;
  const matches = new Set<number>();
  for (const path of paths) {
    const index = known.get(path);
    if (index !== undefined) matches.add(index);
  }
  return matches.size === 1 ? [...matches][0] : undefined;
}

type Raw = { target: string; kind: ImportItem["kind"]; line: number; key: string };

/** 保留第一条重复关系（同一 target+kind）。 */
function collect(imports: readonly ImportItem[]): Raw[] {
  const seen = new Set<string>();
  const out: Raw[] = [];
  for (const item of imports) {
    const key = `${item.target}\u0000${item.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ target: item.target, kind: item.kind, line: item.line, key });
  }
  return out;
}

function pathOf(guide: CodeGuide, source: Source): string | undefined {
  const step = Number.isInteger(source.step) ? guide.steps[source.step - 1] : undefined;
  const file = step && Number.isInteger(source.file) ? step.files[source.file - 1] : undefined;
  const path = file && normalizePath(file.path);
  return path || undefined;
}

export function modulesOf(guide: CodeGuide): ModuleView[] {
  if (!guide.analysis) return [];
  const sources = guide.analysis.sources;
  const paths = sources.map((source) => pathOf(guide, source));
  const known = new Map<string, number>();
  paths.forEach((path, index) => {
    if (path !== undefined && !known.has(path)) known.set(path, index);
  });
  const incoming: number[][] = sources.map(() => []);
  const views: ModuleView[] = [];

  for (let index = 0; index < sources.length; index++) {
    const source = sources[index]!;
    const fromPath = paths[index];
    const partial = Boolean(source.partial);
    const before = source.before;
    const current = collect(source.imports);
    const old = before ? collect(before.imports) : undefined;
    const oldByKey = new Map(old?.map((item) => [item.key, item] as const));
    const currentKeys = new Set(current.map((item) => item.key));
    const relations: Relation[] = [];
    const destinationOf = (target: string) =>
      fromPath === undefined ? undefined : resolveTarget(fromPath, target, known);

    for (const item of current) {
      const matched = oldByKey.get(item.key);
      const status: Relation["status"] = matched ? "same" : !before || partial ? "unknown" : "added";
      const relation: Relation = { target: item.target, kind: item.kind, line: item.line, status };
      if (matched) relation.oldLine = matched.line;
      const destination = destinationOf(item.target);
      if (destination !== undefined) relation.destination = destination;
      relations.push(relation);
      if (destination !== undefined && destination !== index) {
        const list = incoming[destination]!;
        if (!list.includes(index)) list.push(index);
      }
    }
    for (const item of old ?? []) {
      if (currentKeys.has(item.key)) continue;
      const relation: Relation = {
        target: item.target,
        kind: item.kind,
        line: item.line,
        oldLine: item.line,
        status: partial ? "unknown" : "removed",
        oldOnly: true,
      };
      const destination = destinationOf(item.target);
      if (destination !== undefined) relation.destination = destination;
      relations.push(relation);
    }

    const view: ModuleView = { index, path: fromPath ?? "", incoming: [], relations, partial };
    if (before) view.baseline = before.source;
    views.push(view);
  }
  views.forEach((view, index) => {
    view.incoming = incoming[index]!;
  });
  return views;
}

function lineCount(code: string): number {
  if (!code) return 0;
  const lines = code.split(/\r\n|\r|\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

type Fragment = { step: number; file: number; old: boolean; source?: Baseline; start: number; end: number; notes: GuideFile["notes"] };

function fragmentOf(step: number, file: number, guideFile: GuideFile, before: boolean): Fragment | undefined {
  const view = before ? guideFile.before : guideFile;
  if (!view) return undefined;
  const count = lineCount(view.code);
  if (count === 0) return undefined;
  const start = Math.round(view.startLine);
  return {
    step,
    file,
    old: before,
    source: before ? guideFile.before!.source : undefined,
    start,
    end: start + count - 1,
    notes: guideFile.notes,
  };
}

function noteIndexAt(notes: GuideFile["notes"], line: number): number {
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i];
    if (!note) continue;
    const a = Math.round(note.line);
    const b = typeof note.endLine === "number" ? Math.round(note.endLine) : a;
    if (line >= Math.min(a, b) && line <= Math.max(a, b)) return i;
  }
  return 0;
}

export function locationOf(
  guide: CodeGuide,
  index: number,
  line: number,
  before: boolean,
): Location | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  const sources = guide.analysis?.sources ?? [];
  const primary = Number.isInteger(index) ? sources[index] : undefined;
  if (!primary) return undefined;
  const primaryPath = pathOf(guide, primary);
  if (primaryPath === undefined) return undefined;

  // before 时只能命中与 primary 同 path 的来源一致的旧片段。
  const oldSource = primary.before?.source;
  if (before && oldSource === undefined) return undefined;

  const hit = (s: number, f: number): Location | undefined => {
    const file = guide.steps[s]?.files[f];
    if (!file || normalizePath(file.path) !== primaryPath) return undefined;
    const fragment = fragmentOf(s, f, file, before);
    if (!fragment || line < fragment.start || line > fragment.end) return undefined;
    if (before && fragment.source !== oldSource) return undefined;
    return {
      step: s,
      file: f,
      note: before ? 0 : noteIndexAt(fragment.notes, line),
      line,
      before,
    };
  };

  const own = hit(primary.step - 1, primary.file - 1);
  if (own) return own;
  for (let s = 0; s < guide.steps.length; s++) {
    const files = guide.steps[s]!.files;
    for (let f = 0; f < files.length; f++) {
      if (s === primary.step - 1 && f === primary.file - 1) continue;
      const found = hit(s, f);
      if (found) return found;
    }
  }
  return undefined;
}
