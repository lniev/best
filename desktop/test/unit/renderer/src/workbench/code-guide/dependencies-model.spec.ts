import type { CodeGuide } from "@best/contracts";
import { describe, expect, it } from "vitest";
import {
  locationOf,
  modulesOf,
} from "../../../../../../src/renderer/src/workbench/code-guide/dependencies-model";

type GuideFile = CodeGuide["steps"][number]["files"][number];
type Analysis = NonNullable<CodeGuide["analysis"]>;
type Source = Analysis["sources"][number];
type ImportItem = Source["imports"][number];
type Note = GuideFile["notes"][number];

const file = (
  path: string,
  code: string,
  startLine = 1,
  before?: GuideFile["before"],
  notes: Note[] = [{ line: startLine, title: "n", body: "b" }],
): GuideFile => ({ path, startLine, code, before, notes });

const imp = (target: string, line: number, kind: ImportItem["kind"] = "import"): ImportItem => ({
  target,
  kind,
  line,
});

const source = (
  step: number,
  fileIndex: number,
  imports: ImportItem[],
  extra: Partial<Source> = {},
): Source => ({ step, file: fileIndex, imports, ...extra });

const make = (files: GuideFile[], sources: Source[]): CodeGuide => ({
  id: "00000000-0000-4000-8000-000000000000",
  title: "t",
  steps: [{ title: "s", summary: "s", files }],
  analysis: { sources, entities: [] },
});

const multiImport = [
  'import a from "./util";',
  'import b from "../shared";',
  'import c from "./dir/";',
  'import d from "./dir";',
  'import e from "react";',
  'import f from "./lib.js";',
].join("\n");

describe("dependencies-model modulesOf", () => {
  it("解析相对路径、省略扩展名与 index.ts，.js 引用 TS，包不猜测", () => {
    const model = make(
      [
        file("src/app/main.ts", multiImport),
        file("src/app/util.ts", ""),
        file("src/shared/index.ts", ""),
        file("src/app/dir/index.ts", ""),
        file("src/app/lib.ts", ""),
      ],
      [
        source(1, 1, [
          imp("./util", 1, "export"),
          imp("../shared", 2, "type"),
          imp("./dir/", 3, "dynamic"),
          imp("./dir", 4, "require"),
          imp("react", 5),
          imp("./lib.js", 6),
        ]),
        source(1, 2, []),
        source(1, 3, []),
        source(1, 4, []),
        source(1, 5, []),
      ],
    );
    const [main] = modulesOf(model);
    expect(main!.path).toBe("src/app/main.ts");
    expect(main!.relations.map((r) => r.destination)).toEqual([1, 2, 3, 3, undefined, 4]);
  });

  it("不能逃逸且歧义不误匹配", () => {
    const model = make(
      [
        file("src/a/main.ts", 'import a from "../../../etc/x";\nimport b from "./x";'),
        file("src/a/x.ts", ""),
        file("src/a/x/index.ts", ""),
        file("src/b.ts", ""),
      ],
      [
        source(1, 1, [imp("../../../etc/x", 1, "dynamic"), imp("./x", 2)]),
        source(1, 2, []),
        source(1, 3, []),
        source(1, 4, []),
      ],
    );
    const [main] = modulesOf(model);
    expect(main!.relations.every((r) => r.destination === undefined)).toBe(true);
  });

  it("incoming 只认当前关系且不重复", () => {
    const model = make(
      [file("src/a.ts", 'import b from "./b";'), file("src/b.ts", ""), file("src/c.ts", "")],
      [
        source(1, 1, [imp("./b", 1), imp("./b", 2), imp("./c", 3)]),
        source(1, 2, []),
        source(1, 3, []),
      ],
    );
    const modules = modulesOf(model);
    expect(modules[1]!.incoming).toEqual([0]);
    expect(modules[2]!.incoming).toEqual([0]);
    expect(modules[0]!.incoming).toEqual([]);
    expect(modules[0]!.index).toBe(0);
  });

  it("turn 基线区分新增、移除、未变（仅行号变动）", () => {
    const model = make(
      [
        file("src/a.ts", 'import a from "./kept";\nimport b from "./new";', 10, {
          startLine: 1,
          code: 'import a from "./kept";\nimport b from "./gone";',
          source: "turn",
        }),
        file("src/kept.ts", "", 8, { startLine: 1, code: "import a from './a';", source: "turn" }),
        file("src/new.ts", "", 4),
      ],
      [
        source(1, 1, [imp("./kept", 10, "import"), imp("./new", 11, "export")], {
          before: {
            source: "turn",
            imports: [imp("./kept", 3, "import"), imp("./gone", 4, "require")],
          },
        }),
        source(1, 2, [imp("./a", 8, "type")], {
          before: { source: "turn", imports: [imp("./a", 2, "type")] },
        }),
        source(1, 3, [imp("./b", 4, "dynamic")]),
      ],
    );
    const modules = modulesOf(model);
    const main = modules[0]!;
    expect(main.baseline).toBe("turn");
    const kept = main.relations.find((r) => r.target === "./kept")!;
    expect(kept).toMatchObject({ status: "same", line: 10, oldLine: 3, destination: 1 });
    const gone = main.relations.find((r) => r.target === "./gone")!;
    expect(gone).toMatchObject({ status: "removed", line: 4, oldLine: 4, oldOnly: true });
    expect(gone.destination).toBeUndefined();
    const added = main.relations.find((r) => r.target === "./new")!;
    expect(added).toMatchObject({ status: "added", line: 11, destination: 2, kind: "export" });
    const keptModule = modules[1]!;
    expect(keptModule.baseline).toBe("turn");
    expect(keptModule.relations[0]).toMatchObject({ status: "same", line: 8, oldLine: 2 });
    expect(modules[2]!.relations[0]).toMatchObject({ status: "unknown" });
  });

  it("js/mjs 引用映射到 ts/tsx/mts 与目录 index", () => {
    const model = make(
      [
        file("src/a.ts", 'import a from "./component.js";\nimport b from "./helpers";\nimport c from "./b.mjs";'),
        file("src/component.tsx", ""),
        file("src/helpers/index.js", ""),
        file("src/b.mts", ""),
      ],
      [
        source(1, 1, [imp("./component.js", 1), imp("./helpers", 2), imp("./b.mjs", 3)]),
        source(1, 2, []),
        source(1, 3, []),
        source(1, 4, []),
      ],
    );
    const [main] = modulesOf(model);
    expect(main!.path).toBe("src/a.ts");
    expect(main!.relations.map((r) => r.destination)).toEqual([1, 2, 3]);
  });

  it("git 基线与 partial 标记", () => {
    const model = make(
      [
        file("src/a.ts", 'import a from "./b";', 5, {
          startLine: 1,
          code: 'import a from "./b";',
          source: "git",
        }),
        file("src/b.ts", ""),
      ],
      [
        source(1, 1, [imp("./b", 5)], {
          partial: true,
          before: { source: "git", imports: [imp("./b", 2)] },
        }),
        source(1, 2, []),
      ],
    );
    const [a, b] = modulesOf(model);
    expect(a!.baseline).toBe("git");
    expect(a!.partial).toBe(true);
    expect(a!.relations[0]).toMatchObject({ status: "same", line: 5, oldLine: 2, destination: 1 });
    expect(b!.partial).toBe(false);
    expect(b!.baseline).toBeUndefined();
  });

  it("无基线全部 unknown 但当前关系正常计入 incoming", () => {
    const model = make(
      [file("src/a.ts", 'import b from "./b";'), file("src/b.ts", "")],
      [source(1, 1, [imp("./b", 1)]), source(1, 2, [])],
    );
    const [main, target] = modulesOf(model);
    expect(main!.baseline).toBeUndefined();
    expect(main!.relations[0]).toMatchObject({ status: "unknown", destination: 1 });
    expect(target!.incoming).toEqual([0]);
  });

  it("partial 单侧边不确定：旧版独有的 unknown 不计入 incoming", () => {
    const model = make(
      [file("src/a.ts", 'import a from "./b";'), file("src/b.ts", ""), file("src/c.ts", "")],
      [
        source(1, 1, [imp("./b", 1)], {
          partial: true,
          before: { source: "git", imports: [imp("./c", 2)] },
        }),
        source(1, 2, []),
        source(1, 3, []),
      ],
    );
    const [a, b, c] = modulesOf(model);
    expect(a!.partial).toBe(true);
    expect(a!.relations).toMatchObject([
      { target: "./b", status: "unknown", destination: 1 },
      { target: "./c", status: "unknown", line: 2, destination: 2 },
    ]);
    expect(b!.incoming).toEqual([0]);
    expect(c!.incoming).toEqual([]);
  });

  it("无 analysis 时无关系", () => {
    const g: CodeGuide = {
      id: "00000000-0000-4000-8000-000000000000",
      title: "t",
      steps: [{ title: "s", summary: "s", files: [file("src/a.ts", "")] }],
    };
    expect(modulesOf(g)).toEqual([]);
  });
});

describe("dependencies-model locationOf", () => {
  const doc = () =>
    make(
      [
        file("src/a.ts", "l1\nl2\n", 10, { startLine: 20, code: "l1\nl2\n", source: "git" }),
        file("src/a.ts", "m1\r\nm2\r\n", 5, { startLine: 7, code: "m1\r\nm2\r\n", source: "turn" }),
        file("src/b.ts", "b1\nb2\nb3\n", 1, undefined, [
          { line: 1, title: "a", body: "b" },
          { line: 3, title: "a", body: "b" },
        ]),
      ],
      [
        source(1, 1, [], {
          before: { source: "git", imports: [] },
        }),
        source(1, 2, [], {
          before: { source: "turn", imports: [imp("./b", 2)] },
        }),
        source(1, 3, []),
      ],
    );

  it("CRLF/末尾换行不多算", () => {
    const g = doc();
    expect(locationOf(g, 0, 10, false)).toEqual({ step: 0, file: 0, note: 0, line: 10, before: false });
    expect(locationOf(g, 0, 11, false)).toEqual({ step: 0, file: 0, note: 0, line: 11, before: false });
    expect(locationOf(g, 0, 12, false)).toBeUndefined();
    expect(locationOf(g, 1, 5, false)).toEqual({ step: 0, file: 1, note: 0, line: 5, before: false });
    expect(locationOf(g, 1, 6, false)).toEqual({ step: 0, file: 1, note: 0, line: 6, before: false });
    expect(locationOf(g, 1, 7, false)).toBeUndefined();
  });

  it("改前来源一致，片段外为 undefined", () => {
    const g = doc();
    expect(locationOf(g, 0, 20, true)).toEqual({ step: 0, file: 0, note: 0, line: 20, before: true });
    expect(locationOf(g, 0, 21, true)).toEqual({ step: 0, file: 0, note: 0, line: 21, before: true });
    expect(locationOf(g, 0, 22, true)).toBeUndefined();
    expect(locationOf(g, 0, 19, true)).toBeUndefined();
    expect(locationOf(g, 1, 8, true)).toEqual({ step: 0, file: 1, note: 0, line: 8, before: true });
    expect(locationOf(g, 1, 9, true)).toBeUndefined();
  });

  it("0 号源码可跳到同 path 第 1 号片段第 5 行，旧版来源不同不可跳，3 行文件不间接跳转", () => {
    const g = doc();
    expect(locationOf(g, 0, 5, false)).toEqual({ step: 0, file: 1, note: 0, line: 5, before: false });
    expect(locationOf(g, 0, 7, true)).toBeUndefined();
    expect(locationOf(g, 0, 3, false)).toBeUndefined();
  });

  it("模块位置无对应 note 仍跳转，默认 note 0", () => {
    const g: CodeGuide = {
      id: "00000000-0000-4000-8000-000000000000",
      title: "t",
      steps: [
        {
          title: "s",
          summary: "s",
          files: [file("src/a.ts", "x1\nx2\nx3\n", 10, undefined, [])],
        },
      ],
      analysis: { sources: [source(1, 1, [])], entities: [] },
    };
    expect(locationOf(g, 0, 12, false)).toEqual({ step: 0, file: 0, note: 0, line: 12, before: false });
  });

  it("多 note locate note 索引", () => {
    const g = doc();
    expect(locationOf(g, 2, 1, false)).toMatchObject({ file: 2, note: 0, line: 1 });
    expect(locationOf(g, 2, 3, false)).toMatchObject({ file: 2, note: 1, line: 3 });
  });
});
