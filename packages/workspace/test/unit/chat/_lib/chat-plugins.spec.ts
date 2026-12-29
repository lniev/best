import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkPluginChoice,
  validToolChoice,
  pluginSelection,
} from "../../../../src/chat/_lib/chat-plugins";
import type { ChatMcpApi, ChatTool } from "../../../../src/chat/_lib/chat-mcp";
import { calendar, id } from "./chat-plugins.fixture";

function picker() {
  const never = async () => assert.fail();
  const api: ChatMcpApi = {
    signal: new AbortController().signal,
    listMcpApprovals: never,
    decideMcpApproval: never,
    listMcpConnections: never,
    listMcpTools: never,
  };
  return { api, selected: [], change: never, userId: 1, epoch: 0 };
}

test("only an explicit installation opens its own bound chat references; no automatic choice or name fallback", async () => {
  const f = calendar();
  const view = picker();
  assert.equal(f.tools({ ...view, userId: 2 })?.plugins, undefined);
  const row = f.catalog.list[0];
  f.catalog.list.push({ ...row, installationId: id(), enabled: false });
  f.targets.push({
    ...f.bound,
    link: { ...f.link, ref: "unlisted", linkId: id() },
  });
  const tools = f.tools(view)!;
  assert.equal(tools.plugins?.length, 1);
  assert.equal(tools.plugin, undefined);
  assert.equal(f.reads(), 0);
  const options = await tools.plugins![0].open(new AbortController().signal);
  assert.deepEqual(options.tools, [f.bound]);
  const choice = { options, selected: [f.bound] };
  assert.equal(validToolChoice([], choice), true);
  assert.equal(validToolChoice([], { options, selected: [] }), false);
  assert.equal(
    validToolChoice([], { options, selected: [{ ...f.bound }] }),
    false,
  );
  assert.equal(
    validToolChoice([], { options, selected: [f.bound, f.bound] }),
    false,
  );
  const signal = new AbortController().signal;
  const checked = await checkPluginChoice(view.api, choice, signal);
  assert.deepEqual(pluginSelection(checked), { ...f.at, tools: [f.link] });
  await assert.rejects(checkPluginChoice(picker().api, choice, signal));
  for (const replacement of [
    { connectionId: id() },
    { serviceId: id() },
    { origin: "https://other.example" },
    { hasCredential: false },
    { link: { ...f.link, linkId: id() } },
    { link: { ...f.link, revision: 8 } },
  ]) {
    f.targets[0] = { ...f.bound, ...replacement };
    await assert.rejects(checkPluginChoice(view.api, choice, signal));
  }
  f.lease.abort();
  assert.equal(validToolChoice([], choice), false);
});

test("personal and plugin choices share the 16 logical tool limit, including different revisions", async () => {
  const f = calendar();
  const options = await f
    .tools(picker())!
    .plugins![0].open(new AbortController().signal);
  const plugin = { options, selected: options.tools };
  const personal: ChatTool[] = Array.from({ length: 16 }, () => ({
    ...f.bound,
    transport: "streamable-http",
    description: "日历",
    revision: 7,
    id: "mcp.t" + id().replaceAll("-", "") + "@1",
  }));
  assert.ok(validToolChoice(personal));
  assert.ok(validToolChoice(personal.slice(1), plugin));
  assert.ok(!validToolChoice(personal, plugin));
  assert.ok(
    !validToolChoice(
      [{ ...personal[0], id: f.link.toolId.replace("@2", "@3") }],
      plugin,
    ),
  );
});
