import { describe, expect, it } from "vitest";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  edgeLocation,
  resolveFlow,
  selectModule,
} from "../../../../../../src/renderer/src/workbench/code-guide/architecture-state";

const guide: CodeGuide = {
  id: "00000000-0000-4000-8000-000000000001",
  title: "Guide",
  steps: [0, 1].map(() => ({
    title: "Step",
    summary: "Summary",
    files: [0, 1].map(() => ({
      path: "a.ts",
      startLine: 1,
      code: "",
      notes: [0, 1].map(() => ({ line: 1, title: "Note", body: "Body" })),
    })),
  })),
  architecture: {
    summary: "Arch",
    edges: [
      { from: 1, to: 2, label: "Edge", file: 1, note: 1, verified: true },
      { from: 2, to: 1, label: "Edge", file: 2, note: 2, verified: true },
    ],
    flows: [{ title: "Flow", steps: [1, 2, 1] }],
  },
};
const pos: CodeGuidePosition = {
  step: 1,
  file: 2,
  note: 3,
  mode: "diff",
  view: "flow",
  flow: 0,
  folded: [0],
};

describe("architecture-state", () => {
  it("edgeLocation maps the second module/file/note to the first module", () => {
    expect(edgeLocation(guide, 0)).toEqual({ step: 0, file: 0, note: 0 });
    expect(edgeLocation(guide, 1)).toEqual({ step: 1, file: 1, note: 1 });
    expect(edgeLocation(guide, 9)).toBeUndefined();
  });

  it("resolveFlow keeps the flow axis with repeated steps and falls back", () => {
    expect(resolveFlow(guide, { ...pos, flow: 0, step: 1 })).toEqual({
      index: 0,
      steps: [0, 1, 0],
      step: 1,
    });
    expect(resolveFlow(guide, { ...pos, flow: 5, step: 3 })).toEqual({
      index: 0,
      steps: [0, 1, 0],
      step: 0,
    });
  });

  it("selectModule keeps view and flow, resetting file, note, folded and mode", () => {
    const next = selectModule(pos, 1, 0, 0);
    expect(next).toMatchObject({
      step: 1, file: 0, note: 0, mode: "diff", view: "flow", flow: 0,
    });
    expect(next.folded).toBeUndefined();
  });
});
