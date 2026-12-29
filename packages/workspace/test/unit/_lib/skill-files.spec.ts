import assert from "node:assert/strict";
import { test } from "node:test";
import { SKILL_PACKAGE_LIMITS as limits } from "@best/contracts";
import { previewSkillFiles } from "../../../src/_lib/skill-files";
import { validateSkill } from "../../../src/_lib/skills";

const body = "  # 原文 🌟\r\n\t- 项目  \r\n";
const header =
  "\uFEFF---\r\nname: notes\r\ndescription: 摘要\r\nmetadata:\r\n  display-name: 笔记\r\n  version: '1.0'\r\n---\r\n";
const manifest = JSON.stringify({
  schemaVersion: 1,
  requires: ["desk.tickets.summary@1"],
  optional: ["example.read@2"],
});
const markdown = new File([header, body], "SKILL.md");

function entry(
  relative: string,
  content: string,
  name = relative.split("/").at(-1)!,
) {
  return Object.defineProperty(
    new File([content], name),
    "webkitRelativePath",
    { value: relative },
  );
}

test("manual and directory selections preserve every reviewed field without the device path", async () => {
  const reference = "\uFEFF中文\r\n  保留空格\n";
  const manual = await previewSkillFiles({
    files: [new File([manifest], "best.json"), markdown],
    references: [new File([reference], "how_to-1.txt")],
  });
  const directory = await previewSkillFiles({
    directory: [
      entry("notes/references/how_to-1.txt", reference),
      entry("notes/SKILL.md", header + body),
      entry("notes/best.json", manifest),
    ],
  });
  assert.deepEqual(directory, manual);
  assert.deepEqual(manual, {
    ok: true,
    manifest: true,
    exceedsTurnLimit: false,
    draft: {
      name: "笔记",
      slug: "notes",
      sourceVersion: "1.0",
      description: "摘要",
      enabled: true,
      autoTrigger: false,
      instructions: body,
      requires: ["desk.tickets.summary@1"],
      optional: ["example.read@2"],
      references: [{ path: "references/how_to-1.txt", content: reference }],
    },
  });
});

test("standalone SKILL.md needs no tools and reports the turn limit without truncation", async () => {
  const text = "x".repeat(limits.turn + 1);
  const result = await previewSkillFiles({
    files: [new File([header, text], "SKILL.md")],
  });
  assert.ok(result.ok && result.exceedsTurnLimit && !result.manifest);
  assert.equal(result.draft.instructions, text);
  assert.equal(result.draft.requires, undefined);
  assert.equal(result.draft.references, undefined);
});

test("never infer a common basename, collapse paths, accept unsupported extras or guess a reference", async () => {
  const root = entry("notes/SKILL.md", header + body);
  const ref = entry("notes/references/a.md", "a");
  for (const file of [
    ref,
    entry("notes/references/../a.txt", "a"),
    entry("notes/references/%2e%2e.txt", "a"),
    entry("notes/references/nul.txt", "a"),
    entry("notes/references//a.txt", "a"),
    entry("notes/references/a.txt", "a", "b.txt"),
    entry("notes/references/a.txt", "a", "../a.txt"),
    entry("notes/references\\a.md", "a"),
    entry("other/references/a.md", "a"),
    entry("/notes/references/a.md", "a"),
    entry("notes/d/references/a.md", "a"),
    entry("notes/scripts/run.sh", "a"),
    entry("notes/assets/file.zip", "a"),
    new File(["text"], "best.json"),
  ])
    assert.equal(
      (await previewSkillFiles({ directory: [root, ref, file] })).ok,
      false,
    );
  for (const folder of [
    "wrong",
    " notes",
    ".",
    "..",
    "C:",
    "\\machine",
    "notes/extra",
  ]) {
    assert.equal(
      (
        await previewSkillFiles({
          directory: [entry(folder + "/SKILL.md", header + body)],
        })
      ).ok,
      false,
    );
  }
  for (const files of [
    [],
    [root],
    [markdown, markdown],
    [markdown, new File(["a"], "a.md")],
    [new File([manifest], "best.json")],
  ]) {
    assert.equal((await previewSkillFiles({ files })).ok, false);
  }
  assert.equal(
    (
      await previewSkillFiles({
        files: [markdown],
        references: [new File(["a"], "../a.md")],
      })
    ).ok,
    false,
  );
});

test("all selection limits and file types are checked before reading a single byte", async (t) => {
  const skill = new File([header, body], "SKILL.md");
  const read = t.mock.method(skill, "arrayBuffer");
  const ref = (i: number) =>
    new File(["字".repeat(limits.referenceBytes / 3)], i + ".md");
  const refs = Array.from({ length: 4 }, (_, i) => ref(i));
  for (const selection of [
    {
      files: [
        skill,
        new File(["x".repeat(limits.manifestBytes + 1)], "best.json"),
      ],
    },
    { files: [skill, new File(["x"], "script.py")] },
    { files: [skill], references: [new File(["字".repeat(2001)], "x.md")] },
    { files: [skill], references: [...refs, new File(["a"], "e.txt")] },
    {
      files: [skill],
      references: Array.from(
        { length: limits.references + 1 },
        (_, i) => new File(["a"], i + ".txt"),
      ),
    },
    { files: [skill], references: [new File([], "empty.txt")] },
    { files: [skill], references: [refs[0], refs[0]] },
  ])
    assert.equal((await previewSkillFiles(selection)).ok, false);
  assert.equal(read.mock.callCount(), 0);
  const large = new File(["x".repeat(limits.packageBytes)], "SKILL.md");
  const largeRead = t.mock.method(large, "arrayBuffer");
  assert.equal(
    (await previewSkillFiles({ files: [large], references: [ref(0)] })).ok,
    false,
  );
  assert.equal(largeRead.mock.callCount(), 0);
  assert.ok((await previewSkillFiles({ files: [skill], references: refs })).ok);
});

test("invalid UTF-8, inaccessible or changed files, binary controls and manifest errors fail without diagnostics", async (t) => {
  const denied = new File(["x"], "denied.md");
  t.mock.method(denied, "arrayBuffer", async () => {
    throw new Error("private path");
  });
  const changed = new File(["x"], "changed.md");
  t.mock.method(changed, "arrayBuffer", async () => new ArrayBuffer(9));
  for (const file of [
    new File([new Uint8Array([0x61, 0xc0, 0xaf])], "bad.txt"),
    denied,
    changed,
    new File(["a\0b"], "binary.md"),
    new File(["password: private"], "config.md"),
  ]) {
    const result = await previewSkillFiles({
      files: [markdown],
      references: [file],
    });
    assert.ok(!result.ok);
    assert.doesNotMatch(result.message, /private|denied|config|binary|changed/);
  }
  const bad = await previewSkillFiles({
    files: [markdown, new File(['{"secret":"private"}'], "best.json")],
  });
  assert.ok(!bad.ok);
  assert.match(bad.message, /best.json/);
  assert.doesNotMatch(bad.message, /private/);
});

test("editor reports cross-group and field-level failures without an undefined key", async () => {
  const preview = await previewSkillFiles({ files: [markdown] });
  assert.ok(preview.ok);
  const invalid = validateSkill({
    ...preview.draft,
    requires: ["example.read@1"],
    optional: ["example.read@1"],
  });
  assert.ok(!invalid.ok && invalid.errors.requires);
  assert.deepEqual(Object.keys(invalid.errors), ["requires"]);
  const bad = validateSkill({
    ...preview.draft,
    optional: ["no-version"],
    sourceVersion: "!",
    references: [{ path: "../x", content: "x" }],
  });
  assert.ok(
    !bad.ok &&
      bad.errors.optional &&
      bad.errors.sourceVersion &&
      bad.errors.references,
  );
});
