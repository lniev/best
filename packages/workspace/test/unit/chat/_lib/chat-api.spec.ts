import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listAvailableModels,
  listConversations,
  listMessages,
  updateConversation,
} from "../../../../src/chat/_lib/chat-api";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi } from "../../../../src/api";

test("generated operations use Web auth, validate replies and forward pagination and cancellation", async (t) => {
  const origin = "https://web.test";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL(origin) },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const now = new Date().toISOString();
  const row = {
    id: crypto.randomUUID(),
    title: "问题",
    modelId: crypto.randomUUID(),
    pinnedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  let data: unknown = row;
  const { auth } = createWorkspaceClients();
  const { api } = createWorkspaceApi(auth);
  const adapter = t.mock.method(auth, "fetch", async () =>
    Response.json({ code: 0, message: "ok", requestId: "rid", data }),
  );
  const cancel = new AbortController();
  const input = {
    clientConversationId: crypto.randomUUID(),
    modelId: row.modelId,
  };
  assert.deepEqual(await createConversation(api, input, cancel.signal), row);
  const [url, init] = adapter.mock.calls[0].arguments;
  assert.equal(String(url), origin + "/api/agent/conversations");
  assert.equal(init?.method, "POST");
  assert.equal(init?.body, JSON.stringify(input));
  assert.equal(init?.replay, false);

  const cursor = "opaque&+/=";
  data = { list: [row], nextCursor: cursor };
  assert.deepEqual(await listConversations(api, { limit: 20 }, cancel.signal), data);
  assert.equal(
    String(adapter.mock.calls[1].arguments[0]),
    origin + "/api/agent/conversations?limit=20",
  );
  data = { list: [], nextCursor: null };
  assert.deepEqual(
    await listMessages(api, row.id, { limit: 10, cursor }, cancel.signal),
    data,
  );
  const messages = new URL(String(adapter.mock.calls[2].arguments[0]));
  assert.equal(
    messages.origin + messages.pathname,
    `${origin}/api/agent/conversations/${row.id}/messages`,
  );
  assert.deepEqual(Object.fromEntries(messages.searchParams), {
    limit: "10",
    cursor,
  });

  data = { list: [{ id: row.modelId, name: "模型", isDefault: true }] };
  assert.deepEqual(await listAvailableModels(api, cancel.signal), data);
  const [models, options] = adapter.mock.calls[3].arguments;
  assert.equal(String(models), origin + "/api/agent/models");
  assert.equal(options?.method, "GET");
  cancel.abort();
  for (const call of adapter.mock.calls)
    assert.equal(call.arguments[1]?.signal?.aborted, true);
  await assert.rejects(createConversation(api, input, cancel.signal), {
    name: "AbortError",
  });
  await assert.rejects(listMessages(api, "../auth", { limit: 20 }));
  assert.equal(adapter.mock.callCount(), 4);
  data = { list: [row], nextCursor: null };
  await assert.rejects(listMessages(api, row.id, { limit: 20 }), {
    kind: "validation",
  });
  assert.equal(adapter.mock.callCount(), 5);
});

test("search uses query parameters and all conversation writes disable replay", async (t) => {
  const origin = "https://web.test";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: new URL(origin) },
  });
  t.after(() => Reflect.deleteProperty(globalThis, "window"));
  const now = new Date().toISOString();
  const row = {
    id: crypto.randomUUID(),
    title: "新名字",
    modelId: crypto.randomUUID(),
    pinnedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const search = "标题 %_&+";
  const cursor = "opaque&+/=";
  let data: unknown = { list: [row], nextCursor: null };
  const { auth } = createWorkspaceClients();
  const { api } = createWorkspaceApi(auth);
  const adapter = t.mock.method(auth, "fetch", async () =>
    Response.json({ code: 0, message: "ok", requestId: "rid", data }),
  );
  const cancel = new AbortController();
  assert.deepEqual(
    await listConversations(api, { limit: 20, cursor, search }, cancel.signal),
    data,
  );
  const url = new URL(String(adapter.mock.calls[0].arguments[0]));
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    limit: "20",
    cursor,
    search,
  });
  data = row;
  assert.deepEqual(await getConversation(api, row.id, cancel.signal), row);
  const [detail, options] = adapter.mock.calls[1].arguments;
  assert.equal(String(detail), origin + "/api/agent/conversations/" + row.id);
  assert.equal(options?.method, "GET");
  for (const input of [{ title: row.title }, { pinned: false }]) {
    assert.deepEqual(
      await updateConversation(api, row.id, input, cancel.signal),
      row,
    );
    assert.equal(
      adapter.mock.calls.at(-1)?.arguments[1]?.body,
      JSON.stringify(input),
    );
  }
  data = null;
  assert.equal(await deleteConversation(api, row.id, cancel.signal), undefined);
  cancel.abort();
  assert.equal(options?.signal?.aborted, true);
  const writes = adapter.mock.calls.slice(2);
  assert.deepEqual(
    writes.map(({ arguments: [, init] }) => init?.method),
    ["PATCH", "PATCH", "DELETE"],
  );
  for (const {
    arguments: [target, init],
  } of writes) {
    assert.equal(String(target), origin + "/api/agent/conversations/" + row.id);
    assert.equal(init?.replay, false);
    assert.equal(init?.signal?.aborted, true);
  }
});
