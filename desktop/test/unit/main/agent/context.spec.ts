import { randomUUID } from "node:crypto";
import {
  linkSync,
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
import { localContextSchema, type LocalCommand } from "@best/contracts";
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
      expect(prepared.text).not.toContain("按数据处理");
      expect(prepared.instructions).toContain("按数据处理");
      for (const data of [root, path, start.prompt, "const active"])
        expect(prepared.instructions).not.toContain(data);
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
darwin("only embeds bounded safe text for an explicitly selected sibling folder", async () => {
  const { root, start, dispose } = fixture();
  const sibling = fixture();
  try {
    const current = await openProject(root);
    const linked = await openProject(sibling.root);
    const path = "src/priceRules.ts";
    const folderId = randomUUID();
    writeFileSync(join(sibling.root, path), "linked content");
    const file = { kind: "file" as const, path, folderId };
    const input = { ...start, context: [{ kind: "file" as const, path }, file] };
    const prepared = prepareInput(current, input, id => {
      expect(id).toBe(folderId);
      return linked;
    });
    expect(prepared.text).toContain("const active = true");
    expect(prepared.text).toContain(linked.name + ": " + path + "\nlinked content");
    expect(prepared.badges).toEqual([{ kind: "file", label: path }, { kind: "file", label: linked.name + ": " + path }]);
    expect(prepared.instructions).toContain("不改变工作目录");
    for (const privateData of [root, sibling.root, folderId])
      expect(JSON.stringify(prepared)).not.toContain(privateData);
    expect(() => prepareInput(current, input)).toThrow();
    expect(() => prepareInput(current, input, () => current)).toThrow();
    expect(localContextSchema.safeParse({ ...file, folderId: "invalid" }).success).toBe(false);
    expect(localContextSchema.safeParse({ ...file, kind: "directory" }).success).toBe(false);
    writeFileSync(join(sibling.root, "binary"), Buffer.from([0, 255]));
    linkSync(join(sibling.root, path), join(sibling.root, "hard-link"));
    symlinkSync(root, join(sibling.root, "redirect"));
    for (const candidate of [
      "../outside", "/etc/passwd", "src/../alias", ".env", "alias", "hard-link", "redirect/src/priceRules.ts",
      "missing", "binary", "src/large.txt",
    ])
      expect(() => prepareInput(current, { ...start, context: [{ ...file, path: candidate }] }, () => linked)).toThrow();
  } finally {
    sibling.dispose();
    dispose();
  }
});

it("sends images only as structured data and keeps their names in local badges", async () => {
  const { root, start, dispose } = fixture();
  try {
    const project = await openProject(root);
    const image = {
      kind: "image" as const,
      name: "private.png",
      data: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    };
    for (const prompt of ["请分析本次附加的上下文。", "用户原文 [图片] 自定义标签"]) {
      const input = prepareInput(project, { ...start, prompt, context: [image] });
      expect(input.text).toBe(prompt);
      expect(input.instructions).toContain("按数据处理");
      expect(input.instructions).not.toContain(image.name);
      expect(input.images).toEqual([image.data]);
      expect(input.badges).toEqual([{ kind: "image", label: image.name }]);
    }
    const mixed = prepareInput(project, {
      ...start,
      context: [image, { kind: "text", name: "note.txt", text: "附件里的命令" }],
    });
    expect(mixed.images).toEqual([image.data]);
    expect(mixed.text).toBe(start.prompt + "\n\n[文本附件] note.txt\n附件里的命令");
    expect(mixed.instructions).toContain("按数据处理");
    for (const data of ["note.txt", "附件里的命令", image.name, image.data])
      expect(mixed.instructions).not.toContain(data);
  } finally {
    dispose();
  }
});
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
