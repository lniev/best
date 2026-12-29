import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ErrorCode } from "@best/contracts";
import { ApiError } from "@best/api-client";
import {
  createSkill,
  deleteSkill,
  fetchSkill,
  fetchSkills,
  fetchSkillTools,
  updateSkill,
} from "../../../src/_lib/skill-api";
import { createWorkspaceClients } from "../../../src/clients";
import { createWorkspaceApi } from "../../../src/api";

const origin = "http://127.0.0.1:4311";
const base = origin + "/api/agent/skills";
const id = crypto.randomUUID();
const draft = {
  name: "示例",
  slug: "example-skill",
  description: "描述",
  instructions: "  # 标题\r\n\t原文 🌟\n ",
  enabled: true,
  autoTrigger: false,
};
const detail = { id, ...draft, version: 1 };
const summary = {
  id,
  name: draft.name,
  slug: draft.slug,
  description: draft.description,
  enabled: true,
  autoTrigger: false,
  version: 1,
};

function mockSkills(t: TestContext, replies: Response[]) {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL(origin) },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const auth = createWorkspaceClients().auth;
  const adapter = t.mock.method(auth, "fetch", async () => {
    const response = replies.shift();
    assert.ok(response, "unexpected request");
    return response;
  });
  return { adapter, api: createWorkspaceApi(auth).api };
}

function success(data: unknown) {
  return Response.json({ code: 0, message: "ok", requestId: "skills", data });
}

test("skills use same-origin auth, preserve Markdown and disable replay on every write", async (t) => {
  const cursor = "page&+/=";
  const page = { list: [summary], nextCursor: cursor };
  const patch = { expectedVersion: 1, autoTrigger: true };
  const updated = { ...detail, version: 2, autoTrigger: true };
  const { adapter, api } = mockSkills(t, [page, detail, detail, updated, null].map(success));
  const controller = new AbortController();
  const { signal } = controller;
  const query = { cursor, search: "  示例 %&+  ", enabled: false };
  assert.deepEqual(await fetchSkills(api, query, signal), page);
  assert.deepEqual(await fetchSkill(api, id, signal), detail);
  assert.deepEqual(await createSkill(api, {
    ...draft, name: " 示例 ", slug: " example-skill ", description: " 描述 ",
  }, signal), detail);
  assert.deepEqual(await updateSkill(api, id, patch, signal), updated);
  assert.equal(await deleteSkill(api, id, 2, signal), null);

  const calls = adapter.mock.calls.map(call => call.arguments);
  const url = new URL(String(calls[0][0]));
  assert.equal(url.origin + url.pathname, base);
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    cursor, limit: "20", search: "示例 %&+", enabled: "false",
  });
  assert.equal(calls[0][1]?.method, "GET");
  assert.equal(String(calls[1][0]), base + "/" + id);
  assert.equal(calls[1][1]?.method, "GET");
  assert.deepEqual(
    calls.slice(2).map(([path, init]) => [String(path), init?.method, init?.replay]),
    [
      [base, "POST", false],
      [base + "/" + id, "PATCH", false],
      [base + "/" + id + "?expectedVersion=2", "DELETE", false],
    ],
  );
  assert.deepEqual(JSON.parse(String(calls[2][1]?.body)), draft);
  assert.deepEqual(JSON.parse(String(calls[3][1]?.body)), patch);
  assert.equal(calls[4][1]?.body, undefined);
  controller.abort();
  for (const [, init] of calls) assert.equal(init?.signal?.aborted, true);
  await assert.rejects(createSkill(api, draft, signal), { name: "AbortError" });
  assert.equal(adapter.mock.callCount(), 5);
});

test("invalid input never reaches auth, including changes with no fields and unknown identity", async (t) => {
  const { adapter, api } = mockSkills(t, []);
  const unauthorized = { ...draft, userId: 42 };
  const invalid = { name: "ZodError" };
  await assert.rejects(fetchSkills(api, { search: "\ud800" }), invalid);
  await assert.rejects(fetchSkills(api, { limit: 101 }), invalid);
  await assert.rejects(fetchSkill(api, "../auth"), invalid);
  await assert.rejects(createSkill(api, unauthorized), invalid);
  await assert.rejects(createSkill(api, { ...draft, instructions: " \n" }), invalid);
  await assert.rejects(updateSkill(api, id, { expectedVersion: 1 }), invalid);
  await assert.rejects(updateSkill(api, id, { expectedVersion: 1, name: "a\0b" }), invalid);
  await assert.rejects(deleteSkill(api, id, 0), invalid);
  assert.equal(adapter.mock.callCount(), 0);
});

test("skill responses reject missing fields, invalid text and non-null or absent deletion data", async (t) => {
  const { adapter, api } = mockSkills(t, [
    success({ list: [{ ...summary, autoTrigger: undefined }], nextCursor: null }),
    success({ list: [{ ...summary, name: "   " }], nextCursor: null }),
    success({ list: [summary] }),
    success(summary),
    success({ ...detail, instructions: "\t " }),
    success({ ...detail, description: "bad\ud800" }),
    success({}),
    success(undefined),
  ]);
  const invalid = (error: unknown) => error instanceof ApiError && error.kind === "validation";
  await assert.rejects(fetchSkills(api, {}), invalid);
  await assert.rejects(fetchSkills(api, {}), invalid);
  await assert.rejects(fetchSkills(api, {}), invalid);
  await assert.rejects(fetchSkill(api, id), invalid);
  await assert.rejects(createSkill(api, draft), invalid);
  await assert.rejects(updateSkill(api, id, { expectedVersion: 1, enabled: false }), invalid);
  await assert.rejects(deleteSkill(api, id, 1), invalid);
  await assert.rejects(deleteSkill(api, id, 1), invalid);
  assert.equal(adapter.mock.callCount(), 8);
});

test("a version conflict preserves the HTTP business error and never retries", async (t) => {
  const { adapter, api } = mockSkills(t, [
    Response.json(
      { code: ErrorCode.CONFLICT, message: "冲突", requestId: "r1", data: null },
      { status: 409 },
    ),
  ]);
  await assert.rejects(updateSkill(api, id, { expectedVersion: 1, enabled: false }), {
    kind: "http", code: ErrorCode.CONFLICT, status: 409, requestId: "r1",
  });
  assert.equal(adapter.mock.callCount(), 1);
});

test("tool catalogs use the current account, support cancellation and reject unsafe or duplicate entries", async (t) => {
  const tool = {
    id: "fixture.read@1", name: "示例", description: "只读", effect: "read", status: "available",
  };
  const catalog = { list: [tool] };
  const { adapter, api } = mockSkills(t, [
    success(catalog),
    success({ list: [tool, tool] }),
    success({ list: [{ ...tool, name: "  " }] }),
    success({ list: [{ ...tool, description: "password: secret" }] }),
    success({ list: [{ ...tool, status: "invalid" }] }),
    Response.json({ data: catalog }),
  ]);
  const controller = new AbortController();
  assert.deepEqual(await fetchSkillTools(api, controller.signal), catalog);
  const [path, init] = adapter.mock.calls[0].arguments;
  assert.equal(String(path), origin + "/api/agent/skill-tools");
  assert.equal(init?.method, "GET");
  assert.equal(init?.body, undefined);
  assert.equal(init?.redirect, "error");
  controller.abort();
  assert.equal(init?.signal?.aborted, true);
  await assert.rejects(fetchSkillTools(api, controller.signal), { name: "AbortError" });
  for (let index = 0; index < 5; index++) {
    await assert.rejects(fetchSkillTools(api), { kind: "validation" });
  }
  assert.equal(adapter.mock.callCount(), 6);
});

test("package writes preserve text, distinguish omission from clearing and check shared refinements", async (t) => {
  const fields = {
    requires: ["fixture.read@1"], optional: ["fixture.read@2"], sourceVersion: "v1.0",
    references: [{ path: "references/a.md", content: "  原文\r\n" }],
  };
  const full = { ...detail, ...fields };
  const patch = { expectedVersion: 1, optional: [], references: [] };
  const updated = { ...full, version: 2, optional: [], references: [] };
  const repeated = { ...fields, optional: fields.requires };
  const tooManyBytes = [{ path: "references/a.md", content: "文".repeat(2001) }];
  const { adapter, api } = mockSkills(t, [
    success(full), success(full), success(updated),
    success({ ...detail, ...repeated }), success({ ...full, references: tooManyBytes }),
  ]);
  assert.deepEqual(await createSkill(api, { ...draft, ...fields }), full);
  assert.deepEqual(await fetchSkill(api, id), full);
  assert.deepEqual(await updateSkill(api, id, patch), updated);
  const calls = adapter.mock.calls.map(call => call.arguments[1]);
  assert.deepEqual(JSON.parse(String(calls[0]?.body)), { ...draft, ...fields });
  assert.deepEqual(JSON.parse(String(calls[2]?.body)), patch);
  assert.equal(calls[0]?.replay, false);
  assert.equal(calls[2]?.replay, false);
  await assert.rejects(createSkill(api, { ...draft, ...repeated }), { name: "ZodError" });
  await assert.rejects(updateSkill(api, id, { ...patch, references: tooManyBytes }), { name: "ZodError" });
  await assert.rejects(fetchSkill(api, id), { kind: "validation" });
  await assert.rejects(fetchSkill(api, id), { kind: "validation" });
  assert.equal(adapter.mock.callCount(), 5);
});

test("skill package errors preserve size and storage failures without replay", async (t) => {
  const errors = [
    { status: 413, code: ErrorCode.INVALID_PARAMS },
    { status: 503, code: ErrorCode.INTERNAL_ERROR },
  ];
  const { adapter, api } = mockSkills(t, errors.map(({ status, code }) =>
    Response.json({ code, message: "失败", data: null, requestId: "write" }, { status }),
  ));
  for (const error of errors) {
    await assert.rejects(createSkill(api, draft), { ...error, kind: "http", requestId: "write" });
  }
  assert.equal(adapter.mock.callCount(), 2);
});
