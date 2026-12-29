import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type LocalCommand } from "@best/contracts";
import { prepareInput } from "../../../../src/main/agent/context";
import { inspectProject } from "../../../../src/main/git";
import {
  localToolsAvailable,
  openProject,
} from "../../../../src/main/projects/access";

const darwin = it.runIf(localToolsAvailable);
function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "best-context-unit-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "priceRules.ts"), "const active = true");
  writeFileSync(join(root, "src", "large.txt"), "x".repeat(32769));
  writeFileSync(join(root, ".env"), "private");
  symlinkSync(".env", join(root, "alias"));
  const start: Extract<LocalCommand, { op: "start" }> = {
    op: "start",
    agentId: "codex",
    projectId: randomUUID(),
    taskId: randomUUID(),
    modelId: "default",
    prompt: "Review",
  };
  return {
    root,
    start,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
darwin(
  "ranks project-relative files and directories without exposing credentials or aliases",
  async () => {
    const { root, start, dispose } = fixture();
    try {
      const project = await openProject(root);
      const find = async (query: string) =>
        inspectProject(
          project,
          { op: "search", projectId: start.projectId, query },
          new AbortController().signal,
        );
      expect(await find("prrl")).toEqual({
        op: "search",
        entries: [{ kind: "file", path: "src/priceRules.ts" }],
      });
      expect(await find("src")).toMatchObject({
        entries: expect.arrayContaining([{ kind: "directory", path: "src" }]),
      });
      expect(await find("alias")).toEqual({ op: "search", entries: [] });
      expect(await find("env")).toEqual({ op: "search", entries: [] });
    } finally {
      dispose();
    }
  },
);
darwin(
  "binds the actual unsaved selection and full small text to one turn, keeps large files path-only",
  async () => {
    const { root, start, dispose } = fixture();
    try {
      const project = await openProject(root);
      const path = "src/priceRules.ts";
      const prepared = prepareInput(project, {
        ...start,
        context: [
          { kind: "file", path },
          { kind: "directory", path: "src" },
          { kind: "file", path: "src/large.txt" },
          {
            kind: "selection",
            path,
            startLine: 1,
            endLine: 1,
            text: "const active = false",
          },
        ],
      });
      expect(prepared.text).toContain("const active = true");
      expect(prepared.text).toContain("src/priceRules.ts:1-1");
      expect(prepared.text).toContain("const active = false");
      expect(prepared.text).not.toContain(root);
      expect(prepared.text).not.toContain("x".repeat(50));
      expect(JSON.stringify(prepared.badges)).not.toContain("active");
      for (const candidate of ["../outside", ".env", "alias"])
        expect(() =>
          prepareInput(project, {
            ...start,
            context: [{ kind: "file", path: candidate }],
          }),
        ).toThrow();
      expect(() =>
        prepareInput(project, {
          ...start,
          context: [
            { kind: "text", name: "credentials.json", text: "private" },
          ],
        }),
      ).toThrow();
    } finally {
      dispose();
    }
  },
);
darwin(
  "rejects invalid image input and incompatible agent modalities before dispatch",
  async () => {
    const { root, start, dispose } = fixture();
    try {
      const project = await openProject(root);
      const image = {
        kind: "image" as const,
        name: "test.png",
        data: "data:image/png;base64,YmFkIGltYWdl",
      };
      expect(() =>
        prepareInput(project, { ...start, context: [image] }),
      ).toThrow("图片");
      expect(() =>
        prepareInput(project, { ...start, agentId: "acp", context: [image] }),
      ).toThrow("不支持图片");
    } finally {
      dispose();
    }
  },
);
