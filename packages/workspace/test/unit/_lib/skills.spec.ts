import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { SKILL_LIMITS } from "@best/contracts";
import {
  markImported,
  emptySkillDraft,
  loadSkills,
  skillsStorageKey,
  validateSkill,
  type SkillDraft,
} from "../../../src/_lib/skills";

function draft(overrides: Partial<SkillDraft> = {}): SkillDraft {
  return {
    name: "周报助手",
    slug: "weekly-report",
    description: "整理一周工作记录",
    instructions: "# 规则\n  1. 保留缩进",
    enabled: true,
    autoTrigger: false,
    ...overrides,
  };
}

function installWindow(t: TestContext, localStorage: unknown) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { localStorage },
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, "window");
  });
}

function validEnvelope(userId: string, skills: unknown[]) {
  return JSON.stringify({ version: 1, userId, skills });
}

test("empty drafts are independent and require opt-in to automatic matching", () => {
  const first = emptySkillDraft();
  const second = emptySkillDraft();
  assert.deepEqual(second, {
    name: "",
    slug: "",
    description: "",
    instructions: "",
    enabled: true,
    autoTrigger: false,
  });
  first.name = "changed";
  assert.equal(second.name, "");
});

test("validation trims outer whitespace but preserves instructions verbatim", () => {
  const source = "  # 标题  \n\n\t- 缩进 2 空格\n  保留结尾空格  \n";
  const input = draft({
    name: "  周报助手  ",
    slug: "  weekly-report  ",
    description: "  整理周报  ",
    instructions: source,
  });
  const snapshot = { ...input };
  assert.deepEqual(validateSkill(input), {
    ok: true,
    value: {
      name: "周报助手",
      slug: "weekly-report",
      description: "整理周报",
      instructions: source,
      enabled: true,
      autoTrigger: false,
    },
  });
  assert.deepEqual(input, snapshot);
});

test("blank required fields are rejected while description is optional", () => {
  const blank = validateSkill(
    draft({ name: "   ", slug: "\t\n", instructions: "  \n\t " }),
  );
  assert.equal(blank.ok, false);
  if (!blank.ok) {
    assert.ok(blank.errors.name);
    assert.ok(blank.errors.slug);
    assert.ok(blank.errors.instructions);
    assert.equal(blank.errors.description, undefined);
  }
  const noDescription = validateSkill(draft({ description: "   " }));
  assert.equal(noDescription.ok, true);
  if (noDescription.ok) assert.equal(noDescription.value.description, "");
});

test("skill identifiers accept lowercase slugs only and enforce length limits", () => {
  const invalidSlugs = [
    "Weekly",
    "with space",
    "-leading",
    "trailing-",
    "two--dashes",
    "中文标识",
    "under_score",
    "a".repeat(SKILL_LIMITS.slug + 1),
  ];
  for (const slug of invalidSlugs) {
    const result = validateSkill(draft({ slug }));
    assert.equal(result.ok, false, slug);
    if (!result.ok) assert.ok(result.errors.slug, slug);
  }
  for (const slug of ["weekly-report", "a1", "v2-beta", "x"]) {
    assert.equal(validateSkill(draft({ slug })).ok, true, slug);
  }
  const tooLong = validateSkill(
    draft({
      name: "名".repeat(SKILL_LIMITS.name + 1),
      description: "d".repeat(SKILL_LIMITS.description + 1),
      instructions: "i".repeat(SKILL_LIMITS.instructions + 1),
    }),
  );
  assert.equal(tooLong.ok, false);
  if (!tooLong.ok) {
    assert.ok(tooLong.errors.name);
    assert.ok(tooLong.errors.description);
    assert.ok(tooLong.errors.instructions);
  }
  assert.equal(
    validateSkill(
      draft({
        name: "名".repeat(SKILL_LIMITS.name),
        description: "d".repeat(SKILL_LIMITS.description),
        instructions: "i".repeat(SKILL_LIMITS.instructions),
      }),
    ).ok,
    true,
  );
});

test("runtime non-boolean and non-string values fail safely", () => {
  const badEnabled = validateSkill({
    ...draft(),
    enabled: "yes" as unknown as boolean,
  });
  assert.equal(badEnabled.ok, false);
  if (!badEnabled.ok) assert.ok(badEnabled.errors.enabled);

  const badText = validateSkill({
    ...draft(),
    name: 123 as unknown as string,
    slug: null as unknown as string,
    description: [] as unknown as string,
    instructions: {} as unknown as string,
  });
  assert.equal(badText.ok, false);
  if (!badText.ok) {
    assert.ok(badText.errors.name);
    assert.ok(badText.errors.slug);
    assert.ok(badText.errors.instructions);
  }
});

const record = {
  id: "legacy-1",
  name: "  周报  ",
  slug: "weekly",
  description: "  测试  ",
  instructions: "  # 周报\r\n\t- 内容  \n",
  enabled: false,
};

test("v1 reads only the signed-in account, preserves raw Markdown and drops untrusted keys", (t) => {
  const a = "user/1";
  const b = "user?1";
  const raw = validEnvelope(a, [
    { ...record, autoTrigger: true, role: "admin" },
  ]);
  const entries = new Map([[skillsStorageKey(a), raw]]);
  installWindow(t, {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  });
  assert.notEqual(skillsStorageKey(a), skillsStorageKey(b));
  assert.deepEqual(loadSkills(b), { ok: true, skills: [], invalid: 0 });
  assert.deepEqual(loadSkills(a), {
    ok: true,
    invalid: 0,
    skills: [
      {
        id: record.id,
        input: {
          name: "周报",
          slug: "weekly",
          description: "测试",
          instructions: record.instructions,
          enabled: false,
          autoTrigger: false,
        },
      },
    ],
  });
  assert.equal(entries.size, 1);
  assert.ok(markImported(a, record.id));
  assert.deepEqual(loadSkills(a), { ok: true, skills: [], invalid: 0 });
  assert.equal(entries.get(skillsStorageKey(a)), raw);
  entries.set(skillsStorageKey(b), validEnvelope(b, [record]));
  const second = loadSkills(b);
  assert.ok(second.ok && second.skills.length === 1);
});

test("SSR, blank identities and denied reads do not expose account data or storage exceptions", (t) => {
  assert.equal(loadSkills("one").ok, false);
  let reads = 0;
  installWindow(t, {
    getItem() {
      reads++;
      throw new Error("private storage error");
    },
  });
  for (const id of ["", "   ", null as unknown as string]) {
    assert.equal(loadSkills(id).ok, false);
  }
  assert.equal(reads, 0);
  const result = loadSkills("one");
  assert.equal(result.ok, false);
  if (!result.ok) assert.doesNotMatch(result.message, /private/);
  Object.defineProperty(window, "localStorage", {
    get() {
      throw new Error("blocked");
    },
  });
  assert.equal(loadSkills("one").ok, false);
});

test("corrupt envelopes, account mismatch and ambiguous IDs or slugs fail closed without writes", (t) => {
  let raw = "";
  let writes = 0;
  installWindow(t, {
    getItem: (key: string) => (key === skillsStorageKey("a") ? raw : null),
    setItem() {
      writes++;
    },
  });
  for (raw of [
    "{",
    "null",
    "[]",
    validEnvelope("b", [record]),
    JSON.stringify({ version: 2, userId: "a", skills: [] }),
    JSON.stringify({ version: 1, userId: "a", skills: "bad" }),
    validEnvelope("a", [record, { ...record, slug: "other" }]),
    validEnvelope("a", [record, { ...record, id: "other" }]),
  ])
    assert.equal(loadSkills("a").ok, false);
  assert.equal(writes, 0);
});

test("invalid local records stay local without preventing independent valid imports", (t) => {
  const bad = [
    null,
    {},
    { ...record, id: "" },
    { ...record, slug: "bad--slug" },
    { ...record, enabled: 1 },
    { ...record, name: " " },
    { ...record, instructions: "\n " },
    { ...record, instructions: "bad\0" },
    { ...record, description: "\ud800" },
  ];
  const raw = validEnvelope("a", [...bad, record]);
  installWindow(t, {
    getItem: (key: string) => (key === skillsStorageKey("a") ? raw : null),
  });
  const result = loadSkills("a");
  assert.ok(result.ok);
  assert.equal(result.invalid, bad.length);
  assert.equal(result.skills.length, 1);
  assert.equal(result.skills[0].input.instructions, record.instructions);
});

test("denied and silent receipt write failures are reported without touching v1 content", (t) => {
  const raw = validEnvelope("a", [record]);
  const writes: string[] = [];
  installWindow(t, {
    getItem: (key: string) => (key === skillsStorageKey("a") ? raw : null),
    setItem(key: string) {
      writes.push(key);
      if (writes.length === 1) throw new Error("private quota details");
    },
  });
  assert.equal(markImported("a", record.id), false);
  assert.equal(markImported("a", record.id), false);
  assert.ok(writes.every((key) => key !== skillsStorageKey("a")));
  const loaded = loadSkills("a");
  assert.ok(loaded.ok && loaded.skills.length === 1);
});
