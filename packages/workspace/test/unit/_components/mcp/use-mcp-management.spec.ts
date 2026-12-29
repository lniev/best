import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ApiError } from "@best/api-client";
import type { McpConnection, McpTool } from "@best/contracts";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";
import { createWorkspaceClients } from "../../../../src/clients";
import type { McpManagementApi } from "../../../../src/_components/mcp/mcp-management";
import {
  displayNames,
  useMcpManagement,
  type McpState,
} from "../../../../src/_components/mcp/use-mcp-management";

const first: McpConnection = {
  connectionId: crypto.randomUUID(),
  serviceId: crypto.randomUUID(),
  revision: 7,
  label: "时区",
  transport: "streamable-http",
  hasCredential: false,
  enabled: true,
  status: "available",
};
const input = { label: "时区", endpoint: "https://example.com/mcp" };

test("duplicate labels are distinguished without changing the stored name", () => {
  const other = { ...first, connectionId: crypto.randomUUID() };
  const name = displayNames([first, other]);
  assert.notEqual(name(first), name(other));
  assert.equal(displayNames([first])(first), "时区");
});

test("stopping discovery aborts the request and ignores a late success", async (t) => {
  let signal: AbortSignal | undefined, release!: () => void;
  const h = mount(t, {
    discoverMcpTools: async (_, __, s) => {
      signal = s;
      return new Promise((resolve) => {
        release = () =>
          resolve({
            connection: { ...first, revision: 9 },
            protocolVersion: "2026-07-28",
            tools: { list: [] },
          });
      });
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item: first }));
  h.run((s) => void s.discover());
  h.run((s) => s.stopDiscovery?.());
  assert.equal(signal?.aborted, true);
  release();
  await h.wait((s) => !!s.list && !s.busy);
  assert.match(h.state.notice, /停止/);
  assert.equal(h.state.panel?.item?.revision, 7);
});

test("a local connection returned by a remote write cannot open a detail panel", async (t) => {
  const h = mount(t, {
    createMcpConnection: async () => ({ ...first, transport: "stdio" }),
  });
  await h.open();
  h.run((s) => s.show({ mode: "create" }));
  h.run((s) => void s.save(input));
  await h.wait((s) => !!s.error);
  assert.equal(h.state.panel?.mode, "create");
  assert.equal(h.state.notice, "");
});
const tool: McpTool = {
  connectionId: first.connectionId,
  serviceId: first.serviceId,
  revision: first.revision,
  transport: first.transport,
  id: `mcp.t${crypto.randomUUID().replaceAll("-", "")}@2`,
  name: "查询时间",
  description: "当前时间",
  effect: "read",
  status: "disabled",
};
const unexpected = async (): Promise<never> => {
  throw new Error("unexpected operation");
};

function mount(
  t: TestContext,
  overrides: Partial<McpManagementApi> = {},
  openLocalManager?: () => Promise<void>,
) {
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: new URL("https://web.test"),
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: window,
  });
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    ownerDocument: document,
  });
  const root = createRoot(container as unknown as Element);
  const { auth, query } = createWorkspaceClients();
  const services = createWorkspaceApi(auth);
  let snapshot = {
    status: "authenticated" as const,
    user: { id: 1, username: "one" },
  };
  const subscriptions = new Set<() => void>();
  t.mock.method(auth, "getSnapshot", () => snapshot);
  t.mock.method(auth, "subscribe", (fn: () => void) => {
    subscriptions.add(fn);
    return () => subscriptions.delete(fn);
  });
  t.after(async () => {
    root.unmount();
    query.clear();
    auth.dispose();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });
  const api: McpManagementApi = {
    listMcpConnections: async () => ({ list: [first] }),
    listMcpTools: async () => ({ list: [tool] }),
    createMcpConnection: unexpected,
    replaceMcpConnection: unexpected,
    deleteMcpConnection: unexpected,
    replaceMcpCredential: unexpected,
    setMcpConnectionEnabled: unexpected,
    discoverMcpTools: unexpected,
    setMcpToolEnabled: unexpected,
    ...overrides,
  };
  let state: McpState;
  function Capture({ id }: { id: string }) {
    state = useMcpManagement(id, { api, openLocalManager });
    return null;
  }
  function render() {
    const id = String(snapshot.user.id);
    flushSync(() =>
      root.render(
        createElement(
          WorkspaceApiContext.Provider,
          { value: services },
          createElement(Capture, { key: id, id }),
        ),
      ),
    );
  }
  function run(fn: (s: McpState) => void) {
    flushSync(() => fn(state));
  }
  async function wait(done: (s: McpState) => boolean) {
    const end = Date.now() + 2000;
    do {
      await delay(5);
      if (done(state)) return;
    } while (Date.now() < end);
    assert.fail("MCP state did not settle");
  }
  render();
  return {
    run,
    wait,
    get state() {
      return state;
    },
    async open() {
      run((s) => s.onChange(true));
      await wait((s) => !!s.list);
    },
    switchUser(remount = true) {
      snapshot = { status: "authenticated", user: { id: 2, username: "two" } };
      flushSync(() => subscriptions.forEach((fn) => fn()));
      if (remount) render();
    },
  };
}

test("loads only the active remote tab, clears failed results and retries explicitly", async (t) => {
  let reads = 0;
  const h = mount(t, {
    listMcpConnections: async () => {
      reads++;
      if (reads === 1) throw new Error("private");
      return {
        list: reads === 2 ? [first] : [{ ...first, transport: "stdio" }],
      };
    },
  });
  assert.equal(reads, 0);
  h.run((s) => s.onChange(true));
  await h.wait((s) => !!s.listError);
  assert.equal(reads, 1);
  assert.doesNotMatch(h.state.listError, /private/);
  h.run((s) => s.retry());
  await h.wait((s) => !!s.list);
  assert.deepEqual(h.state.list, [first]);
  h.run((s) => s.retry());
  await h.wait((s) => !!s.listError);
  assert.equal(h.state.list, undefined);
});

test("creates once without retaining credentials or automatically discovering", async (t) => {
  let count = 0,
    discoveries = 0;
  const h = mount(t, {
    createMcpConnection: async (body) => {
      count++;
      assert.equal(body.credential, "synthetic");
      return first;
    },
    discoverMcpTools: async () => {
      discoveries++;
      return unexpected();
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "create" }));
  h.run((s) => {
    void s.save({ ...input, credential: "synthetic" });
    void s.save(input);
  });
  await h.wait((s) => !!s.list && s.panel?.mode === "detail");
  assert.equal(count, 1);
  assert.equal(discoveries, 0);
  assert.doesNotMatch(JSON.stringify(h.state), /synthetic|example.com/);
});

test("failed discovery invalidates the displayed tools and refreshes the revision without replay", async (t) => {
  let item = first,
    attempts = 0;
  const h = mount(t, {
    listMcpConnections: async () => ({ list: [item] }),
    discoverMcpTools: async (id, body) => {
      attempts++;
      assert.equal(id, first.connectionId);
      assert.deepEqual(body, { expectedRevision: 7 });
      item = { ...first, status: "disconnected", revision: 8 };
      throw new Error("private");
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item }));
  await h.wait((s) => !!s.tools);
  h.run((s) => {
    void s.discover();
    void s.discover();
  });
  await h.wait((s) => s.panel?.item?.revision === 8);
  assert.equal(attempts, 1);
  assert.equal(h.state.tools, undefined);
  assert.match(h.state.error, /测试失败/);
});

test("409 keeps the edit on its original revision even when replacing the service", async (t) => {
  let item = first,
    writes = 0;
  const h = mount(t, {
    listMcpConnections: async () => ({ list: [item] }),
    replaceMcpConnection: async (id, body) => {
      writes++;
      assert.equal(id, first.connectionId);
      assert.deepEqual(body, { ...input, expectedRevision: 7 });
      item = { ...first, serviceId: crypto.randomUUID(), revision: 9 };
      throw new ApiError(
        "http",
        "private",
        new Response(null, { status: 409 }),
      );
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "edit", item }));
  h.run((s) => void s.save(input));
  await h.wait((s) => s.list?.[0]?.revision === 9);
  assert.equal(h.state.panel?.item, first);
  assert.equal(h.state.stale, true);
  assert.match(h.state.error, /已更改/);
  h.run((s) => void s.save(input));
  assert.equal(writes, 1);
});

test("only toggles the exact reviewed tool on the displayed connection revision", async (t) => {
  let item = first;
  const writes: unknown[] = [];
  const forbidden = {
    ...tool,
    id: `mcp.t${crypto.randomUUID().replaceAll("-", "")}@1`,
    status: "forbidden" as const,
  };
  const h = mount(t, {
    listMcpConnections: async () => ({ list: [item] }),
    listMcpTools: async () => ({
      list:
        item === first
          ? [tool, forbidden]
          : [{ ...tool, status: "available", revision: item.revision }],
    }),
    setMcpToolEnabled: async (id, body) => {
      writes.push([id, body]);
      item = { ...item, revision: 8 };
      return item;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item }));
  await h.wait((s) => !!s.tools);
  h.run((s) => {
    void s.toggleTool(forbidden);
    void s.toggleTool({ ...tool });
    void s.toggleTool(tool);
  });
  assert.equal(h.state.reviewTool, tool);
  assert.deepEqual(writes, []);
  h.run((s) => {
    void s.confirmTool();
    void s.confirmTool();
  });
  await h.wait((s) => s.tools?.[0]?.revision === 8);
  h.run((s) => void s.toggleTool(tool));
  assert.deepEqual(writes, [
    [
      first.connectionId,
      { expectedRevision: 7, enabled: true, toolId: tool.id },
    ],
  ]);
});

test("cancel and reopen do not call the server or let a stale confirmation enable another tool", async (t) => {
  const calls: string[] = [];
  const other = {
    ...tool,
    id: `mcp.t${crypto.randomUUID().replaceAll("-", "")}@1`,
  };
  const h = mount(t, {
    listMcpConnections: async () => {
      calls.push("connections");
      return { list: [first] };
    },
    listMcpTools: async () => {
      calls.push("tools");
      return { list: [tool, other] };
    },
    setMcpToolEnabled: async (_, body) => {
      calls.push(body.toolId);
      return first;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item: first }));
  await h.wait((s) => !!s.tools);
  h.run((s) => {
    void s.toggleTool(tool);
    void s.toggleTool(other);
  });
  assert.equal(h.state.reviewTool, tool);
  const old = h.state.confirmTool;
  h.run((s) => s.cancelTool());
  assert.equal(h.state.reviewTool, undefined);
  h.run((s) => void s.toggleTool(tool));
  h.run(() => void old());
  assert.deepEqual(calls, ["connections", "tools"]);
  h.run((s) => s.cancelTool());
  h.run((s) => void s.toggleTool(other));
  h.run(() => void old());
  assert.deepEqual(calls, ["connections", "tools"]);
  h.run((s) => void s.confirmTool());
  await h.wait((s) => !!s.tools);
  assert.deepEqual(calls, [
    "connections",
    "tools",
    other.id,
    "connections",
    "tools",
  ]);
});

test("disable is immediate, unavailable and disconnected items cannot be enabled", async (t) => {
  const entries: McpTool[] = (
    ["unavailable", "disconnected", "forbidden", "available"] as const
  ).map((status) => ({
    ...tool,
    status,
    id: `mcp.t${crypto.randomUUID().replaceAll("-", "")}@1`,
  }));
  const calls: unknown[] = [];
  const h = mount(t, {
    listMcpTools: async () => ({ list: entries }),
    setMcpToolEnabled: async (id, body) => {
      calls.push([id, body]);
      return first;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item: first }));
  await h.wait((s) => !!s.tools);
  h.run((s) => {
    for (const entry of entries) void s.toggleTool(entry);
  });
  assert.equal(h.state.reviewTool, undefined);
  assert.deepEqual(calls, [
    [
      first.connectionId,
      { toolId: entries[3].id, enabled: false, expectedRevision: 7 },
    ],
  ]);
});

test("re-discovery invalidates a review and requires an explicit new decision on the changed definition", async (t) => {
  let item = first;
  let entry = tool;
  const calls: unknown[] = [];
  const h = mount(t, {
    listMcpConnections: async () => ({ list: [item] }),
    listMcpTools: async () => ({ list: [entry] }),
    discoverMcpTools: async () => {
      item = { ...item, revision: 9 };
      entry = {
        ...tool,
        revision: 9,
        id: tool.id.replace("@2", "@3"),
        description: "新用途",
      };
      return {
        protocolVersion: "2026-07-28",
        connection: item,
        tools: { list: [entry] },
      };
    },
    setMcpToolEnabled: async (id, body) => {
      calls.push([id, body]);
      return item;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item }));
  await h.wait((s) => !!s.tools);
  h.run((s) => void s.toggleTool(tool));
  const old = h.state.confirmTool;
  h.run((s) => void s.discover());
  await h.wait((s) => s.tools?.[0]?.revision === 9);
  assert.match(h.state.notice, /定义变化.*重新确认/);
  assert.deepEqual(h.state.revisedTools, [entry.id]);
  assert.equal(h.state.reviewTool, undefined);
  h.run(() => void old());
  h.run((s) => void s.toggleTool(entry));
  h.run(() => void old());
  assert.deepEqual(calls, []);
  assert.deepEqual(h.state.reviewTool, entry);
  h.run((s) => void s.confirmTool());
  await h.wait((s) => !!s.tools);
  assert.deepEqual(h.state.revisedTools, []);
  assert.deepEqual(calls, [
    [
      first.connectionId,
      { toolId: entry.id, enabled: true, expectedRevision: 9 },
    ],
  ]);
});

test("permission conflict reloads the directory without replaying or rebasing the decision", async (t) => {
  let item = first;
  let attempts = 0;
  const h = mount(t, {
    listMcpConnections: async () => ({ list: [item] }),
    listMcpTools: async () => ({
      list: [{ ...tool, revision: item.revision }],
    }),
    setMcpToolEnabled: async () => {
      attempts++;
      item = { ...first, revision: 8 };
      throw new ApiError(
        "http",
        "private",
        new Response(null, { status: 409 }),
      );
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item }));
  await h.wait((s) => !!s.tools);
  h.run((s) => void s.toggleTool(s.tools![0]));
  const old = h.state.confirmTool;
  h.run(() => void old());
  await h.wait((s) => s.tools?.[0].revision === 8);
  h.run(() => void old());
  assert.equal(attempts, 1);
  assert.equal(h.state.reviewTool, undefined);
  assert.match(h.state.error, /已更改/);
  assert.doesNotMatch(h.state.error, /private/);
});

test("closing the drawer, reloading or changing account consumes a pending selection without writing", async (t) => {
  let attempts = 0;
  const h = mount(t, {
    setMcpToolEnabled: async () => {
      attempts++;
      return first;
    },
  });
  await h.open();
  for (const change of ["close", "retry", "identity"]) {
    if (!h.state.panel) h.run((s) => s.show({ mode: "detail", item: first }));
    await h.wait((s) => !!s.tools);
    h.run((s) => void s.toggleTool(tool));
    assert.equal(h.state.reviewTool, tool);
    const old = h.state.confirmTool;
    if (change === "identity") h.switchUser(false);
    else if (change === "retry") {
      h.run((s) => s.retry());
      await h.wait((s) => !!s.tools);
    } else h.run((s) => s.show());
    h.run(() => void old());
    assert.equal(h.state.reviewTool, undefined);
    assert.equal(attempts, 0);
  }
});

test("rejects mismatched tool snapshots, retries and cancels a pending read on close", async (t) => {
  let calls = 0,
    signal: AbortSignal | undefined;
  const h = mount(t, {
    listMcpTools: async (_, s) => {
      calls++;
      signal = s;
      if (calls === 1)
        return { list: [{ ...tool, serviceId: crypto.randomUUID() }] };
      return new Promise((resolve) =>
        s.addEventListener("abort", () => resolve({ list: [tool] })),
      );
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "detail", item: first }));
  await h.wait((s) => !!s.toolsError);
  assert.equal(h.state.tools, undefined);
  h.run((s) => s.retry());
  await h.wait(() => calls === 2);
  h.run((s) => s.show());
  assert.equal(signal?.aborted, true);
  await setImmediate();
  assert.equal(h.state.tools, undefined);
});

test("toggle and delete require confirmation and include the displayed revision", async (t) => {
  const writes: unknown[] = [];
  let list = [first];
  const h = mount(t, {
    listMcpConnections: async () => ({ list }),
    setMcpConnectionEnabled: async (id, body) => {
      writes.push([id, body]);
      list = [{ ...first, enabled: false, status: "disabled", revision: 8 }];
      return list[0];
    },
    deleteMcpConnection: async (id, query) => {
      writes.push([id, query]);
      list = [];
      return null;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "remove", item: first }));
  h.run((s) => s.show());
  assert.deepEqual(writes, []);
  h.run((s) => s.show({ mode: "toggle", item: first }));
  h.run((s) => void s.confirm());
  await h.wait((s) => s.list?.[0]?.revision === 8);
  h.run((s) => s.show({ mode: "remove", item: list[0] }));
  h.run((s) => void s.confirm());
  await h.wait((s) => s.list?.length === 0);
  assert.deepEqual(writes, [
    [first.connectionId, { expectedRevision: 7, enabled: false }],
    [first.connectionId, { expectedRevision: 8 }],
  ]);
});

test("clearing credentials sends null without the endpoint or a replacement configuration", async (t) => {
  let body: unknown;
  const h = mount(t, {
    replaceMcpCredential: async (_, input) => {
      body = input;
      return first;
    },
  });
  await h.open();
  h.run((s) => s.show({ mode: "credential", item: first }));
  h.run((s) => void s.credential(null));
  await h.wait((s) => !!s.notice);
  assert.deepEqual(body, { expectedRevision: 7, credential: null });
});

test("a session change aborts the pending write, clears search and ignores late completion", async (t) => {
  let signal: AbortSignal | undefined, release!: () => void;
  const h = mount(t, {
    createMcpConnection: (_, s) => {
      signal = s;
      return new Promise((resolve) => {
        release = () => resolve(first);
      });
    },
  });
  await h.open();
  h.run((s) => {
    s.setSearch("private");
    s.show({ mode: "create" });
  });
  h.run((s) => void s.save(input));
  h.switchUser(false);
  assert.equal(signal?.aborted, true);
  assert.equal(h.state.search, "");
  assert.equal(h.state.active, false);
  release();
  await setImmediate();
  assert.equal(h.state.panel, undefined);
  assert.equal(h.state.list, undefined);
  assert.equal(h.state.notice, "");
});

test("the keyed account view aborts pending reads and never reuses its predecessor's results", async (t) => {
  let signal: AbortSignal | undefined, release!: () => void;
  const h = mount(t, {
    listMcpConnections: async (s) => {
      if (signal) return { list: [] };
      signal = s;
      return new Promise((resolve) => {
        release = () => resolve({ list: [first] });
      });
    },
  });
  h.run((s) => s.onChange(true));
  h.switchUser();
  assert.equal(signal?.aborted, true);
  await h.open();
  release();
  await setImmediate();
  assert.deepEqual(h.state.list, []);
});

test("native manager is called only by explicit action without arguments and hides raw errors", async (t) => {
  const calls: unknown[][] = [];
  const h = mount(t, {}, async (...args) => {
    calls.push(args);
    throw new Error("private");
  });
  await h.open();
  assert.deepEqual(calls, []);
  h.run((s) => void s.openLocal());
  await h.wait((s) => !!s.error);
  assert.deepEqual(calls, [[]]);
  assert.doesNotMatch(h.state.error, /private/);
});
