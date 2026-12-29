import assert from "node:assert/strict";
import { test } from "node:test";
import {
  sendMessageSchema,
  type McpTool,
  type McpConnection,
} from "@best/contracts";
import {
  loadChatTools,
  checkChatTools,
  toolSelection,
  type ChatMcpApi,
} from "../../../../src/chat/_lib/chat-mcp";

const id = () => crypto.randomUUID();
const toolId = () => "mcp.t" + id().replaceAll("-", "") + "@4";
const signal = new AbortController().signal;
const remote: McpConnection = {
  connectionId: id(),
  serviceId: id(),
  revision: 8,
  label: "服务",
  transport: "streamable-http",
  hasCredential: true,
  status: "available",
  enabled: true,
};
const local: McpConnection = {
  ...remote,
  connectionId: id(),
  serviceId: id(),
  transport: "stdio",
  hasCredential: false,
};
function tool(c: McpConnection): McpTool {
  return {
    connectionId: c.connectionId,
    serviceId: c.serviceId,
    transport: c.transport,
    revision: c.revision,
    id: toolId(),
    name: "换算",
    description: "单位换算",
    status: "available",
    effect: "read",
  };
}
const first = tool(remote);
const second = tool(local);

function directory(overrides: Partial<ChatMcpApi> = {}): ChatMcpApi {
  return {
    signal,
    listMcpConnections: async () => ({
      list: [
        remote,
        {
          ...remote,
          connectionId: id(),
          serviceId: id(),
          status: "disconnected",
        },
      ],
    }),
    listMcpTools: async (key) => {
      assert.equal(key, remote.connectionId);
      return { list: [first, { ...tool(remote), status: "disabled" }] };
    },
    listMcpApprovals: async () => assert.fail(),
    decideMcpApproval: async () => assert.fail(),
    ...overrides,
  };
}
test("only reviewed available tools, identical labels remain distinct by full id and source", async () => {
  const web = await loadChatTools(directory(), signal);
  assert.deepEqual(
    web.map((t) => t.id),
    [first.id],
  );
  const tools = await loadChatTools(
    directory({
      listLocalMcpTools: async () => [
        {
          protocolVersion: "2025-11-25",
          connection: local,
          tools: { list: [second] },
        },
      ],
    }),
    signal,
  );
  assert.deepEqual(
    tools.map((t) => t.transport),
    ["streamable-http", "stdio"],
  );
  assert.deepEqual(toolSelection(tools), {
    mcpSelection: { toolIds: [first.id, second.id] },
  });
  assert.throws(() => toolSelection([...tools, ...tools]));
  assert.throws(() =>
    toolSelection(
      Array.from({ length: 17 }, () => ({ ...tools[0], id: toolId() })),
    ),
  );
});

test("reject local in remote directory, conflicting revisions, credentials and late reads", async () => {
  for (const row of [
    second,
    { ...first, revision: 9 },
    { ...first, serviceId: id() },
    { ...first, credential: "not-public" },
  ]) {
    await assert.rejects(
      loadChatTools(
        directory({ listMcpTools: async () => ({ list: [row] }) }),
        signal,
      ),
    );
  }
  await assert.rejects(
    loadChatTools(
      directory({ listMcpConnections: async () => ({ list: [local] }) }),
      signal,
    ),
  );
  const login = new AbortController();
  await assert.rejects(
    loadChatTools(
      directory({
        signal: login.signal,
        listMcpTools: async () => {
          login.abort();
          return { list: [first] };
        },
      }),
      signal,
    ),
    { name: "AbortError" },
  );
});

test("preflight rejects replacement under same name or changed connection even with unchanged tool ID", async () => {
  const api = directory(),
    selection = await loadChatTools(api, signal);
  assert.equal(await checkChatTools(api, selection, signal), true);
  for (const change of [
    { id: toolId() },
    { revision: 9 },
    { serviceId: id() },
    { transport: "stdio" as const },
    { hasCredential: false },
    { description: "变更" },
  ]) {
    assert.equal(
      await checkChatTools(api, [{ ...selection[0], ...change }], signal),
      false,
    );
  }
});

test("ordinary messages omit selection, skill and direct selection may coexist, retry forbids replacements", async () => {
  const base = { clientMessageId: id(), content: "换算" };
  const empty = toolSelection([]);
  assert.deepEqual(sendMessageSchema.parse({ ...base, ...empty }), base);
  const fields = toolSelection(await loadChatTools(directory(), signal));
  for (const extra of [{}, { skillId: id(), skillVersion: 1 }]) {
    const input = { ...base, ...fields, ...extra };
    assert.deepEqual(sendMessageSchema.parse(input), input);
  }
  const retry = { clientMessageId: id(), retryOf: id() };
  assert.deepEqual(sendMessageSchema.parse(retry), retry);
  assert.equal(
    sendMessageSchema.safeParse({ ...retry, ...fields }).success,
    false,
  );
});
