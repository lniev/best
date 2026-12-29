import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { QueryClient, isCancelledError } from "@tanstack/react-query";
import { ApiError, createApiClient, HttpError } from "@best/api-client";
import { createAuthClient } from "@best/auth-client";
import { createAiModelSchema, updateAiModelSchema } from "@best/contracts";
import {
  CreateAiModelSchemaBody,
  UpdateAiModelSchemaBody,
  createGeneratedApi,
} from "@best/api-client/generated";

test("the greeting validates text and preserves the last good value after a business error", async (t) => {
  const query = new QueryClient();
  t.after(() => query.clear());
  const failure = { code: 10001, message: "Invalid", data: null, requestId: "r1" };
  const replies = [
    new Response("Hello World!", { headers: { "Content-Type": "text/html" } }),
    Response.json(failure),
    Response.json({ data: "wrong shape" }),
    Response.json(failure, { status: 400 }),
  ];
  const api = createGeneratedApi(createApiClient({ fetch: async () => replies.shift()! }));
  const options = api.getGetHelloQueryOptions();
  assert.deepEqual(options.queryKey, ["/api"]);
  assert.deepEqual(options.queryKey, api.getGetHelloQueryKey());
  assert.equal(await query.fetchQuery(options), "Hello World!");
  await assert.rejects(query.fetchQuery(options), (error) =>
    error instanceof ApiError && error.kind === "business" && error.code === failure.code,
  );
  const state = query.getQueryState(options.queryKey);
  assert.equal(state?.status, "error");
  assert.ok(state?.error instanceof ApiError);
  assert.equal(state.data, "Hello World!");
  await assert.rejects(api.getHello(), { kind: "validation" });
  await assert.rejects(api.getHello(), (error) =>
    error instanceof HttpError && error.status === 400 && error.requestId === "r1",
  );
  assert.equal(replies.length, 0);
});

test("plain calls and queries use only their own injected SSR client and cache", async (t) => {
  function scope(name: string) {
    const query = new QueryClient();
    t.after(() => query.clear());
    const client = createApiClient({
      baseUrl: `https://${name}.example`,
      fetch: async (url, init) => {
        assert.equal(String(url), `https://${name}.example/api`);
        assert.equal(init?.method, "GET");
        return new Response(name);
      },
    });
    return { query, api: createGeneratedApi(client) };
  }
  const a = scope("first");
  const b = scope("second");
  assert.deepEqual(await Promise.all([
    a.api.getHello(), b.api.getHello(),
    a.query.fetchQuery(a.api.getGetHelloQueryOptions()),
    b.query.fetchQuery(b.api.getGetHelloQueryOptions()),
  ]), ["first", "second", "first", "second"]);
  const key = a.api.getGetHelloQueryKey();
  assert.equal(a.query.getQueryData(key), "first");
  assert.equal(b.query.getQueryData(key), "second");
  for (const name of ["login", "refresh", "logout", "sendMessage"]) assert.equal(name in a.api, false);
});

test("conversation search, updates and delete preserve wire inputs and unwrap JSON data", async () => {
  const id = randomUUID();
  const modelId = randomUUID();
  const now = new Date().toISOString();
  const item = { id, modelId, title: "标题", createdAt: now, updatedAt: now, pinnedAt: now };
  const page = { list: [item], nextCursor: null };
  const params = { search: "标题 %_+&", cursor: "a=b", limit: 5 };
  const base = "/api/agent/conversations";
  const detail = `${base}/${id}`;
  const changes = [{ title: item.title }, { pinned: false }];
  const unpinned = { ...item, pinnedAt: null };
  const replies = [page, item, item, unpinned, null];
  const requests: [string, string | undefined, BodyInit | null | undefined][] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async (url, init) => {
      requests.push([String(url), init?.method, init?.body]);
      return Response.json({ code: 0, message: "success", requestId: "r1", data: replies.shift() });
    },
  }));
  assert.notDeepEqual(api.getListConversationsQueryKey(params), api.getListConversationsQueryKey());
  assert.deepEqual(await api.listConversations(params), page);
  assert.deepEqual(await api.getConversation(id), item);
  assert.deepEqual(await api.updateConversation(id, changes[0]), item);
  assert.deepEqual(await api.updateConversation(id, changes[1]), unpinned);
  assert.equal(await api.deleteConversation(id), null);
  assert.deepEqual(requests, [
    [base + "?" + new URLSearchParams({ ...params, limit: "5" }), "GET", undefined],
    [detail, "GET", undefined],
    [detail, "PATCH", JSON.stringify(changes[0])],
    [detail, "PATCH", JSON.stringify(changes[1])],
    [detail, "DELETE", undefined],
  ]);
});

test("conversation operations validate requests and responses and retain HTTP failures", async () => {
  const id = randomUUID();
  const modelId = randomUUID();
  const now = new Date().toISOString();
  const missingPin = { id, modelId, title: "标题", createdAt: now, updatedAt: now };
  const success = (data: unknown) => Response.json({ code: 0, message: "success", requestId: "r1", data });
  const replies = [
    success(missingPin),
    success({}),
    Response.json({ code: 10003, message: "missing", data: null, requestId: "r2" }, { status: 404 }),
    Response.json({ code: 10005, message: "busy", data: null, requestId: "r3" }, { status: 409 }),
  ];
  const api = createGeneratedApi(createApiClient({ fetch: async () => replies.shift()! }));
  await assert.rejects(api.listConversations({ search: "x".repeat(201) }), { name: "ZodError" });
  await assert.rejects(api.getConversation("bad"), { name: "ZodError" });
  await assert.rejects(api.updateConversation(id, { title: "" }), { name: "ZodError" });
  await assert.rejects(api.deleteConversation("bad"), { name: "ZodError" });
  assert.equal(replies.length, 4);
  await assert.rejects(api.updateConversation(id, { pinned: true }), { kind: "validation" });
  await assert.rejects(api.deleteConversation(id), { kind: "validation" });
  await assert.rejects(api.updateConversation(id, { pinned: false }), { status: 404, requestId: "r2" });
  await assert.rejects(api.deleteConversation(id), { status: 409, requestId: "r3" });
  assert.equal(replies.length, 0);
});

test("conversation create forwards modelId and requires modelId in responses", async () => {
  const id = randomUUID();
  const modelId = randomUUID();
  const clientConversationId = randomUUID();
  const now = new Date().toISOString();
  const created = {
    id, modelId, title: "新会话", createdAt: now, updatedAt: now, pinnedAt: null,
  };
  const { modelId: _missing, ...withoutModelId } = created;
  const success = (data: unknown) =>
    Response.json({ code: 0, message: "success", requestId: "r1", data });
  const replies = [success(created), success(withoutModelId)];
  const requests: [string | undefined, string | null | undefined][] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async (_, init) => {
      requests.push([init?.body as string | undefined, init?.method]);
      return replies.shift()!;
    },
  }));
  assert.deepEqual(
    await api.createConversation({ clientConversationId, modelId }),
    created,
  );
  await assert.rejects(
    api.createConversation({ clientConversationId, modelId: "not-a-uuid" }),
    { name: "ZodError" },
  );
  await assert.rejects(api.createConversation({ clientConversationId }), { kind: "validation" });
  assert.deepEqual(requests, [
    [JSON.stringify({ clientConversationId, modelId }), "POST"],
    [JSON.stringify({ clientConversationId }), "POST"],
  ]);
  assert.equal(replies.length, 0);
});

test("available models and admin operations unwrap JSON and keep wire bodies", async () => {
  const modelId = randomUUID();
  const now = new Date().toISOString();
  const model = {
    id: modelId,
    name: "模型 A",
    providerId: "deepseek",
    modelKey: "deepseek-chat",
    maxOutputTokens: null,
    scope: "all" as const,
    users: [],
    enabled: false,
    isDefault: false,
    lastTestStatus: "untested" as const,
    lastTestAt: null,
    lastTestLatencyMs: null,
    lastTestError: null,
  };
  const available = { list: [{ id: modelId, name: "模型 A", isDefault: true }] };
  const access = { canManageModels: true };
  const userPage = {
    list: [{ id: 7, username: "alice" }], total: 1, page: 2, pageSize: 20,
  };
  const providers = {
    list: [{
      id: "deepseek",
      name: "DeepSeek",
      protocol: "openai-compatible",
      baseUrl: "https://api.deepseek.com",
      configured: true,
    }],
  };
  const models = { list: [model] };
  const updated = {
    ...model,
    name: "模型 B",
    maxOutputTokens: 1024,
    scope: "selected" as const,
    users: [{ id: 7, username: "alice" }],
  };
  const enabled = { ...model, enabled: true };
  const defaulted = { ...model, enabled: true, isDefault: true };
  const translation = { model: { id: modelId, name: model.name } };
  const selected = { ...enabled, isTranslationDefault: true };
  const tested = {
    ...model,
    lastTestStatus: "failed" as const,
    lastTestAt: now,
    lastTestLatencyMs: 12,
    lastTestError: "连接超时",
  };
  const replies = [
    available, translation, { model: null }, access, userPage, providers, models,
    model, updated, enabled, defaulted, selected, tested,
  ];
  const requests: {
    url: string;
    method: string | undefined;
    body: BodyInit | null | undefined;
    contentType: string | null;
  }[] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        body: init?.body,
        contentType: new Headers(init?.headers).get("content-type"),
      });
      return Response.json({
        code: 0, message: "success", requestId: "r1", data: replies.shift(),
      });
    },
  }));
  const createBody = {
    name: "模型 A",
    providerId: "deepseek",
    modelKey: "deepseek-chat",
    maxOutputTokens: null,
    scope: "all" as const,
    userIds: [],
  };
  const updateBody = {
    name: "模型 B",
    maxOutputTokens: 1024,
    scope: "selected" as const,
    userIds: [7],
  };
  assert.deepEqual(await api.listAvailableModels(), available);
  assert.deepEqual(await api.getTranslationModel(), translation);
  assert.deepEqual(await api.getTranslationModel(), { model: null });
  assert.deepEqual(await api.getModelAccess(), access);
  assert.deepEqual(
    await api.listModelUsers({ search: "a b", page: 2, pageSize: 20 }),
    userPage,
  );
  assert.deepEqual(await api.listModelProviders(), providers);
  assert.deepEqual(await api.listAiModels(), models);
  assert.deepEqual(await api.createAiModel(createBody), model);
  assert.deepEqual(await api.updateAiModel(modelId, updateBody), updated);
  assert.deepEqual(await api.setAiModelEnabled(modelId, { enabled: true }), enabled);
  assert.deepEqual(await api.setDefaultAiModel(modelId), defaulted);
  assert.deepEqual(await api.setTranslationAiModel(modelId), selected);
  assert.deepEqual(await api.testAiModel(modelId), tested);
  const admin = "/api/admin/models";
  assert.deepEqual(requests, [
    {
      url: "/api/agent/models", method: "GET", body: undefined, contentType: null,
    },
    ...Array(2).fill({
      url: "/api/agent/translation-model", method: "GET", body: undefined, contentType: null,
    }),
    {
      url: "/api/admin/model-access", method: "GET", body: undefined, contentType: null,
    },
    {
      url: "/api/admin/model-users?search=a+b&page=2&pageSize=20",
      method: "GET", body: undefined, contentType: null,
    },
    {
      url: "/api/admin/model-providers", method: "GET", body: undefined, contentType: null,
    },
    {
      url: admin, method: "GET", body: undefined, contentType: null,
    },
    {
      url: admin,
      method: "POST",
      body: JSON.stringify(createBody),
      contentType: "application/json",
    },
    {
      url: `${admin}/${modelId}`,
      method: "PATCH",
      body: JSON.stringify(updateBody),
      contentType: "application/json",
    },
    {
      url: `${admin}/${modelId}/enabled`,
      method: "PUT",
      body: JSON.stringify({ enabled: true }),
      contentType: "application/json",
    },
    {
      url: `${admin}/${modelId}/default`,
      method: "PUT",
      body: undefined,
      contentType: null,
    },
    {
      url: `${admin}/${modelId}/translation`,
      method: "PUT",
      body: undefined,
      contentType: null,
    },
    {
      url: `${admin}/${modelId}/test`,
      method: "POST",
      body: undefined,
      contentType: null,
    },
  ]);
  assert.equal(replies.length, 0);
});

test("model operations validate local inputs and keep HTTP and business failures", async () => {
  const id = randomUUID();
  const success = (data: unknown) =>
    Response.json({ code: 0, message: "success", requestId: "r1", data });
  const replies = [
    success({ list: [{ id: "bad", name: "x", isDefault: true }] }),
    Response.json(
      { code: 10002, message: "无模型管理权限", data: null, requestId: "r403" },
      { status: 403 },
    ),
    Response.json(
      { code: 10005, message: "配置已变化", data: null, requestId: "r409" },
      { status: 409 },
    ),
    Response.json(
      { code: 10004, message: "请求过于频繁", data: null, requestId: "r429" },
      { status: 429 },
    ),
    Response.json(
      { code: 10001, message: "参数错误", data: null, requestId: "r200" },
    ),
  ];
  const api = createGeneratedApi(createApiClient({ fetch: async () => replies.shift()! }));
  await assert.rejects(api.listAvailableModels(), { kind: "validation" });
  await assert.rejects(api.getModelAccess(), {
    kind: "http", status: 403, code: 10002, requestId: "r403",
  });
  await assert.rejects(api.setDefaultAiModel(id), {
    kind: "http", status: 409, code: 10005, requestId: "r409",
  });
  await assert.rejects(api.testAiModel(id), {
    kind: "http", status: 429, code: 10004, requestId: "r429",
  });
  await assert.rejects(api.listAiModels(), {
    kind: "business", code: 10001, requestId: "r200",
  });
  assert.equal(replies.length, 0);

  let calls = 0;
  const untouched = createGeneratedApi(createApiClient({
    fetch: async () => {
      calls++;
      return success(null);
    },
  }));
  await assert.rejects(untouched.listModelUsers({ pageSize: 101 }), { name: "ZodError" });
  await assert.rejects(untouched.listModelUsers({ search: "x".repeat(201) }), { name: "ZodError" });
  await assert.rejects(
    untouched.createAiModel({
      name: "x",
      providerId: "deepseek",
      modelKey: "bad key",
      maxOutputTokens: null,
      scope: "all",
      userIds: [],
    }),
    { name: "ZodError" },
  );
  await assert.rejects(
    untouched.updateAiModel("bad", {
      name: "x", maxOutputTokens: null, scope: "all", userIds: [],
    }),
    { name: "ZodError" },
  );
  await assert.rejects(
    untouched.setAiModelEnabled(id, { enabled: "yes" as unknown as boolean }),
    { name: "ZodError" },
  );
  await assert.rejects(untouched.setDefaultAiModel("bad"), { name: "ZodError" });
  await assert.rejects(untouched.setTranslationAiModel("bad"), { name: "ZodError" });
  await assert.rejects(untouched.testAiModel("bad"), { name: "ZodError" });
  assert.equal(calls, 0);
});

test("generated validators are local and shared contracts own business validation", () => {
  const create = {
    name: "  ",
    providerId: "deepseek",
    modelKey: "model",
    maxOutputTokens: null,
    scope: "selected" as const,
    userIds: [],
    enabled: true,
  };
  assert.doesNotThrow(() => CreateAiModelSchemaBody.parse(create));
  assert.equal(createAiModelSchema.safeParse(create).success, false);

  const update = {
    name: "ok",
    maxOutputTokens: null,
    scope: "selected" as const,
    userIds: [1, 1],
    providerId: "deepseek",
  };
  assert.doesNotThrow(() => UpdateAiModelSchemaBody.parse(update));
  assert.equal(updateAiModelSchema.safeParse(update).success, false);
});

test("generated writes send replay:false once through the real auth adapter", async (t) => {
  const origin = "http://web.localhost:4311";
  let marker: string | null = null;
  const browser = Object.assign(new EventTarget(), {
    location: new URL(origin),
    localStorage: {
      getItem: () => marker,
      setItem: (_key: string, value: string) => { marker = value; },
    },
    navigator: {
      locks: { request: (_key: string, run: () => Promise<void>) => run() },
    },
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
  const auth = createAuthClient({ app: "web", onSessionChange: () => {} });
  t.after(() => {
    auth.dispose();
    Reflect.deleteProperty(globalThis, "window");
  });
  let rotations = 0;
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url, origin).pathname === "/api/auth/refresh") {
      rotations++;
      return Response.json({
        code: 0,
        message: "success",
        requestId: "r",
        data: {
          user: { id: 1, username: "admin" },
          expiresIn: 900,
          tokenType: "Bearer",
          accessToken: randomUUID(),
        },
      });
    }
    assert.equal(new Headers(init?.headers).get("authorization")?.startsWith("Bearer "), true);
    attempts++;
    return Response.json(
      { code: 20003, message: "令牌已过期", data: null, requestId: "expired" },
      { status: 401 },
    );
  });
  await auth.restore();
  const api = createGeneratedApi(createApiClient({ auth }));
  const id = randomUUID();
  const createBody = {
    name: "模型 A",
    providerId: "deepseek",
    modelKey: "deepseek-chat",
    maxOutputTokens: null,
    scope: "all" as const,
    userIds: [],
  };
  const updateBody = {
    name: "模型 B",
    maxOutputTokens: null,
    scope: "all" as const,
    userIds: [],
  };
  await assert.rejects(
    api.createAiModel(createBody, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.updateAiModel(id, updateBody, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.setAiModelEnabled(id, { enabled: true }, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.setDefaultAiModel(id, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.setTranslationAiModel(id, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.testAiModel(id, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.createConversation(
      { clientConversationId: randomUUID(), modelId: id },
      { replay: false },
    ),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.createSkill({ name: "技能", slug: "test", instructions: "text" }, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.updateSkill(id, { expectedVersion: 1, enabled: false }, { replay: false }),
    { kind: "http", status: 401 },
  );
  await assert.rejects(
    api.deleteSkill(id, { expectedVersion: 1 }, { replay: false }),
    { kind: "http", status: 401 },
  );
  assert.equal(attempts, 10);
  assert.equal(rotations, 1);
});

test("the caller and Query can each cancel a generated request", async (t) => {
  const query = new QueryClient();
  t.after(() => query.clear());
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async (_, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  }));
  const options = api.getGetHelloQueryOptions({ request: { signal: controller.signal } });
  const first = query.fetchQuery(options);
  await query.cancelQueries({ queryKey: options.queryKey });
  await assert.rejects(first, isCancelledError);
  assert.equal(signals[0].aborted, true);
  assert.equal(controller.signal.aborted, false);

  const second = query.fetchQuery(options);
  controller.abort();
  await assert.rejects(second, { kind: "abort" });
  assert.equal(signals[1].aborted, true);
  assert.equal(signals.length, 2);
});

test("history preserves optional and null skill snapshots, validates versions and excludes instructions", async () => {
  const conversationId = randomUUID();
  const now = new Date().toISOString();
  const row = {
    id: randomUUID(), conversationId, role: "assistant", content: "reply", status: "completed",
    parentId: randomUUID(), clientMessageId: randomUUID(), createdAt: now, updatedAt: now,
  };
  const skill = { id: randomUUID(), name: "发送时名称", version: 3 };
  const history = [row, { ...row, skill: null }, { ...row, skill }];
  const replies = [
    [row, { ...row, skill: null }, { ...row, skill: { ...skill, instructions: "private" } }],
    [{ ...row, skill: { ...skill, version: 0 } }],
    [{ ...row, skill: { id: skill.id, name: skill.name } }],
  ];
  const api = createGeneratedApi(createApiClient({
    fetch: async () => Response.json({
      code: 0, requestId: "history", message: "ok", data: { list: replies.shift(), nextCursor: null },
    }),
  }));
  assert.deepEqual(await api.listMessages(conversationId), { list: history, nextCursor: null });
  await assert.rejects(api.listMessages(conversationId), { kind: "validation", requestId: "history" });
  await assert.rejects(api.listMessages(conversationId), { kind: "validation", requestId: "history" });
});

test("skill tools use an unparameterized GET and validate read-only catalog responses", async () => {
  const tool = {
    id: "fixture.read@1", name: "示例", description: "只读", effect: "read", status: "available",
  };
  const replies = [{ list: [] }, { list: [tool] }, { list: [{ ...tool, effect: "write" }] },
    { list: [{ ...tool, status: "unknown" }] }, { list: [{ ...tool, id: "fixture.read" }] }];
  const api = createGeneratedApi(createApiClient({
    fetch: async (url, init) => {
      assert.equal(String(url), "/api/agent/skill-tools");
      assert.equal(init?.method, "GET");
      assert.equal(init?.body, undefined);
      return Response.json({ code: 0, requestId: "tools", message: "ok", data: replies.shift() });
    },
  }));
  assert.deepEqual(api.getListSkillToolsQueryKey(), ["/api/agent/skill-tools"]);
  assert.deepEqual(await api.listSkillTools(), { list: [] });
  assert.deepEqual(await api.listSkillTools(), { list: [tool] });
  for (let index = 0; index < 3; index++) {
    await assert.rejects(api.listSkillTools(), { kind: "validation", requestId: "tools" });
  }
  assert.equal(replies.length, 0);
});

test("skill package data survives generated create, detail and partial updates", async () => {
  const id = randomUUID();
  const draft = {
    name: "示例", slug: "example", description: "", instructions: "正文", enabled: true, autoTrigger: false,
    requires: ["fixture.read@1"], optional: ["fixture.read@2"], sourceVersion: "1.0+test",
    references: [{ path: "references/a.md", content: "  引用\r\n" }],
  };
  const detail = { id, version: 1, ...draft };
  const patch = { expectedVersion: 1, requires: [], references: [] };
  const updated = { ...detail, version: 2, requires: [], references: [] };
  const replies = [detail, detail, updated, { ...detail, references: [{ path: "../a.md", content: "x" }] }];
  const calls: unknown[] = [];
  const api = createGeneratedApi(createApiClient({
    fetch: async (url, init) => {
      calls.push([String(url), init?.method, init?.body && JSON.parse(String(init.body))]);
      return Response.json({ code: 0, requestId: "skill", message: "ok", data: replies.shift() });
    },
  }));
  assert.deepEqual(await api.createSkill(draft, { replay: false }), detail);
  assert.deepEqual(await api.getSkill(id), detail);
  assert.deepEqual(await api.updateSkill(id, patch, { replay: false }), updated);
  await assert.rejects(api.getSkill(id), { kind: "validation", requestId: "skill" });
  await assert.rejects(api.createSkill({ ...draft, requires: ["fixture.read"] }), { name: "ZodError" });
  await assert.rejects(api.updateSkill(id, { ...patch, sourceVersion: "bad value" }), { name: "ZodError" });
  const base = "/api/agent/skills";
  assert.deepEqual(calls, [
    [base, "POST", draft], [base + "/" + id, "GET", undefined],
    [base + "/" + id, "PATCH", patch], [base + "/" + id, "GET", undefined],
  ]);
});
