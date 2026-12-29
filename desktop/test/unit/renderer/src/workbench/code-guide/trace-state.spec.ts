import { describe, expect, it } from "vitest";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  traceHops,
  tracePosition,
  traceQuestion,
} from "../../../../../../src/renderer/src/workbench/code-guide/trace-state";

const guide = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "Guide",
  steps: [
    {
      title: "入口模块",
      summary: "入口",
      files: [
        {
          path: "src/a.ts",
          startLine: 10,
          code: "a()\nb()\nc()\nd()\ne()\nf()\ng()\nh()\ni()\nj()\nk()",
          notes: [
            { line: 13, title: "A 批注", body: "A 内容" },
            { line: 15, endLine: 18, title: "A2 批注", body: "A2 内容" },
          ],
        },
      ],
    },
    {
      title: "处理模块",
      summary: "处理",
      files: [
        {
          path: "src/c.ts",
          startLine: 10,
          code: "c()",
          notes: [{ line: 10, title: "C 批注", body: "C 内容" }],
        },
        {
          path: "src/d.ts",
          startLine: 40,
          code: "a()\nb()\nc()",
          notes: [{ line: 41, title: "D 批注", body: "D 内容" }],
        },
      ],
    },
  ],
  architecture: {
    summary: "Arch",
    edges: [
      { from: 1, to: 2, label: "入口调用处理", file: 1, note: 2, verified: true, symbol: "handle", data: "请求体", result: "响应体" },
      { from: 2, to: 1, label: "处理回写入口", file: 2, note: 1, verified: false },
      { from: 1, to: 1, label: "入口自调用", file: 1, note: 1, verified: true },
    ],
    flows: [
      { title: "请求往返", steps: [1, 2, 1] },
      { title: "回查流程", steps: [2, 1] },
      { title: "入口循环", steps: [1, 1] },
    ],
  },
} satisfies CodeGuide;

const pos: CodeGuidePosition = {
  step: 0,
  file: 0,
  note: 1,
  mode: "after",
  view: "data",
  flow: 0,
  hop: 0,
  zoom: 1.5,
  panX: 12,
  panY: -8,
  viewportWidth: 800,
  viewportHeight: 600,
  folded: [0],
  line: 7,
};

describe("trace-state", () => {
  it("重访、反向、多文件注释与自调用", () => {
    const hops = traceHops(guide, 0);
    expect(hops).toHaveLength(2);
    expect(hops[0]).toMatchObject({ index: 0, from: 0, to: 1, edge: { from: 1, to: 2 }, target: { step: 0, file: 0, note: 1 } });
    expect(hops[1]).toMatchObject({ index: 1, from: 1, to: 0, edge: { from: 2, to: 1 }, target: { step: 1, file: 1, note: 0 } });
    expect(traceHops(guide, 1)[0].target).toEqual({ step: 1, file: 1, note: 0 });
    expect(traceHops(guide, 2)[0]).toMatchObject({ from: 0, to: 0, edge: { from: 1, to: 1 }, target: { step: 0, file: 0, note: 0 } });
  });

  it("歧义与无方向证据不跳错，无效编号返回空", () => {
    const ambiguous = {
      ...guide,
      architecture: {
        ...guide.architecture,
        edges: [
          { from: 2, to: 1, label: "反向一", file: 2, note: 1, verified: false },
          { from: 2, to: 1, label: "反向二", file: 2, note: 1, verified: false },
        ],
        flows: [{ title: "正向", steps: [1, 2] }, { title: "正向二", steps: [2, 1] }, { title: "坏", steps: [1, 9] }],
      },
    } satisfies CodeGuide;
    expect(traceHops(ambiguous, 0)[0]).toMatchObject({ index: 0, from: 0, to: 1 });
    expect(traceHops(ambiguous, 0)[0].edge).toBeUndefined();
    expect(traceHops(ambiguous, 0)[0].target).toBeUndefined();
    expect(traceHops(ambiguous, 1)[0].target).toBeUndefined();
    expect(traceHops(ambiguous, 2)).toEqual([]);
  });

  it("data 图保留 view，清理并覆盖新位置", () => {
    const next = tracePosition(pos, 2, traceHops(guide, 0)[0]);
    expect(next).toMatchObject({
      view: "data",
      flow: 2,
      hop: 0,
      step: 0,
      file: 0,
      note: 1,
      mode: "diff",
      zoom: 1.5,
      panX: 12,
      panY: -8,
      viewportWidth: 800,
      viewportHeight: 600,
    });
    expect(next.folded).toEqual([]);
    expect(next.line).toBeUndefined();
  });

  it("绝对行号问句与旧导读无数据保持", () => {
    const hops = traceHops(guide, 0);
    const first = traceQuestion(guide, 0, hops[0]);
    expect(first.split("\n")[0]).toMatch(/^请.*？/);
    expect(first).toContain("请求往返");
    expect(first).toContain("入口模块");
    expect(first).toContain("处理模块");
    expect(first).toContain("源码匹配");
    expect(first).toContain("src/a.ts:15-18");
    expect(first).toContain("批注：A2 批注");
    expect(first).not.toContain("A2 内容");
    expect(first).toContain("数据：请求体");
    expect(first).toContain("结果：响应体");
    const second = traceQuestion(guide, 0, hops[1]);
    expect(second).toContain("AI 推断");
    expect(second).toContain("src/d.ts:41");
    expect(second).not.toContain("数据：");
    expect(second).not.toContain("结果：");
    const legacy = traceQuestion(guide, 1, traceHops(guide, 1)[0]);
    expect(legacy).toContain("回查流程");
    expect(legacy).not.toContain("数据：");
    expect(legacy).not.toContain("结果：");
    const noEdge: CodeGuide = {
      ...guide,
      architecture: { ...guide.architecture, edges: [], flows: [{ title: "空", steps: [1, 2] }] },
    };
    const unknown = traceQuestion(noEdge, 0, traceHops(noEdge, 0)[0]);
    expect(unknown).toContain("请");
    expect(unknown).toContain("核对");
  });
});
