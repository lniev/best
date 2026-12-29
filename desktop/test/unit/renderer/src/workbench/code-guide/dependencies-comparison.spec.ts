import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Comparison, {
  comparisonIndex,
  fileChanges,
} from "../../../../../../src/renderer/src/workbench/code-guide/dependencies-comparison";
import type {
  ModuleView,
  Relation,
} from "../../../../../../src/renderer/src/workbench/code-guide/dependencies-model";

const rel = (target: string, line: number, extra: Partial<Relation> = {}): Relation => ({
  target,
  kind: "import",
  line,
  status: "same",
  ...extra,
});

const mod = (index: number, extra: Partial<ModuleView> = {}): ModuleView => ({
  index,
  path: `src/m${index}.ts`,
  relations: [],
  incoming: [],
  partial: false,
  baseline: "turn",
  ...extra,
});

describe("fileChanges", () => {
  it("skips modules without baseline or partial, and line-only moves", () => {
    const modules = [
      mod(0, { baseline: undefined, relations: [rel("a", 1, { status: "added" })] }),
      mod(1, { partial: true, relations: [rel("a", 1, { status: "added" })] }),
      mod(2, { relations: [rel("a", 5, { oldLine: 2, status: "same" })] }),
    ];
    expect(fileChanges(modules)).toEqual([]);
  });

  it("aggregates added/removed and uses direct deduped incoming as affected", () => {
    const modules = [
      mod(0, { incoming: [1, 1, 0], relations: [rel("a", 1, { status: "added" }), rel("b", 2, { status: "removed", oldLine: 2 })] }),
      mod(1, { incoming: [0, 0, 1, 2], relations: [rel("c", 3, { status: "added" })] }),
      mod(2, { incoming: [1], relations: [rel("d", 4, { oldLine: 4, status: "same" })] }),
    ];
    expect(fileChanges(modules)).toEqual([
      { index: 0, added: 1, removed: 1, affected: [1] },
      { index: 1, added: 1, removed: 0, affected: [0, 2] },
    ]);
  });
});

describe("comparisonIndex", () => {
  const changed = [mod(0), mod(1, { relations: [rel("a", 1, { status: "added" })] }), mod(2, { relations: [rel("b", 1, { status: "removed" })] })];
  it("prefers first changed, honors valid preferred including 0, ignores invalid", () => {
    expect(comparisonIndex(changed)).toBe(1);
    expect(comparisonIndex(changed, 0)).toBe(0);
    expect(comparisonIndex(changed, 2)).toBe(2);
    expect(comparisonIndex(changed, 9)).toBe(1);
  });
  it("falls back to 0 when unchanged and -1 when empty", () => {
    expect(comparisonIndex([mod(0), mod(1)])).toBe(0);
    expect(comparisonIndex([])).toBe(-1);
  });
});

describe("Comparison", () => {
  const current = mod(0, {
    baseline: undefined,
    relations: [rel("a", 1, { status: "unknown" }), rel("b", 2, { status: "unknown" })],
  });
  it("renders each relation once and no fabricated old column without baseline", () => {
    const html = renderToStaticMarkup(
      createElement(Comparison, {
        modules: [current],
        current,
        active: true,
        onOpen: () => {},
        renderRow: (_m, r, key) => createElement("li", { key, "data-row": r.target }, r.target),
      }),
    );
    expect(html.match(/data-row="a"/g)?.length).toBe(1);
    expect(html.match(/data-row="b"/g)?.length).toBe(1);
    expect(html).not.toContain("改前");
  });

  it("renders two added and one removed once each with affected path and no empty same toggle", () => {
    const modules = [
      mod(0, {
        relations: [
          rel("a", 1, { status: "added" }),
          rel("b", 2, { status: "added" }),
          rel("c", 3, { status: "removed", oldOnly: true, oldLine: 1 }),
        ],
        incoming: [1],
      }),
      mod(1),
    ];
    const html = renderToStaticMarkup(
      createElement(Comparison, {
        modules,
        current: modules[0],
        active: true,
        onOpen: () => {},
        renderRow: (_m, r, key) => createElement("li", { key, "data-row": r.target }, r.target),
      }),
    );
    expect(html.match(/data-row="a"/g)?.length).toBe(1);
    expect(html.match(/data-row="b"/g)?.length).toBe(1);
    expect(html.match(/data-row="c"/g)?.length).toBe(1);
    expect(html).toContain("改后 · 新增 2");
    expect(html).toContain("改前 · 移除 1");
    expect(html).toContain("src/m1.ts");
    expect(html).not.toContain("未变化 0");
  });
});
