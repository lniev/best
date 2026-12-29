import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { ErrorCode, type Skill } from "@best/contracts";
import { createWorkspaceClients } from "../../../../src/clients";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";
import { useSkills } from "../../../../src/_components/skills/use-skills";
import { useSkillImport } from "../../../../src/_components/skills/use-skill-import";
import { usePackageImport } from "../../../../src/_components/skills/use-package-import";
import {
  changeDependency,
  useSkillTools,
} from "../../../../src/_components/skills/use-skill-tools";
import { skillsStorageKey } from "../../../../src/_lib/skills";

const original: Skill = {
  id: crypto.randomUUID(),
  name: "整理笔记",
  slug: "notes",
  description: "",
  instructions: "# 整理",
  enabled: true,
  autoTrigger: false,
  version: 4,
};
const other = {
  ...original,
  id: crypto.randomUUID(),
  slug: "outline",
  name: "写提纲",
};
const markdown = "  # 标题\n\n\t- 子项  \n";
const ok = (data: unknown) =>
  Response.json({ code: 0, message: "ok", requestId: "rid", data });
const conflict = () =>
  Response.json(
    { code: ErrorCode.CONFLICT, message: "private detail", requestId: "rid" },
    { status: 409 },
  );
const fail = () =>
  Response.json({ message: "private detail" }, { status: 500 });
function page(skills: Skill[], nextCursor: string | null = null) {
  return ok({
    list: skills.map(
      ({ id, name, slug, description, version, enabled, autoTrigger }) => ({
        id,
        name,
        slug,
        description,
        version,
        enabled,
        autoTrigger,
      }),
    ),
    nextCursor,
  });
}

type Call = {
  url: URL;
  method: string;
  body: Record<string, unknown>;
  signal?: AbortSignal | null;
};
function mount(
  t: TestContext,
  respond: (call: Call) => Response | Promise<Response> | undefined,
  legacy: unknown[] = [],
  withTools = false,
) {
  const entries = new Map<string, string>();
  if (legacy.length)
    entries.set(
      skillsStorageKey("1"),
      JSON.stringify({ version: 1, userId: "1", skills: legacy }),
    );
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
  });
  const window = Object.assign(new EventTarget(), {
    document,
    HTMLIFrameElement: class {},
    location: new URL("https://web.test"),
    localStorage: {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => entries.set(key, value),
    },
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
  let user = { id: 1, username: "one" };
  let snapshot = { status: "authenticated" as const, user };
  t.mock.method(auth, "getSnapshot", () => snapshot);
  const calls: Call[] = [];
  t.mock.method(auth, "fetch", async (target: string, init: RequestInit) => {
    const url = new URL(target);
    const call = {
      url,
      method: init.method ?? "GET",
      body: JSON.parse(String(init.body ?? "{}")),
      signal: init.signal,
    };
    calls.push(call);
    const response = respond(call);
    if (response) return response;
    if (call.method !== "GET") return fail();
    if (url.pathname.endsWith("/skills")) return page([original, other]);
    return ok(url.pathname.endsWith(other.id) ? other : original);
  });
  t.after(async () => {
    root.unmount();
    query.clear();
    await setImmediate();
    Reflect.deleteProperty(globalThis, "window");
  });
  let state: ReturnType<typeof useSkills>;
  let migration: ReturnType<typeof useSkillImport>;
  let packageImport: ReturnType<typeof usePackageImport>;
  let tools: ReturnType<typeof useSkillTools>;
  function Tools({ userId }: { userId: string }) {
    tools = useSkillTools(userId);
    return null;
  }
  function Capture({ userId }: { userId: string }) {
    state = useSkills(userId);
    migration = useSkillImport(userId, state.refreshLists);
    packageImport = usePackageImport(userId, state.refreshLists);
    return withTools ? createElement(Tools, { userId }) : null;
  }
  function render(id: number) {
    user = { id, username: String(id) };
    snapshot = { status: "authenticated", user };
    query.clear();
    flushSync(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: query },
          createElement(
            WorkspaceApiContext.Provider,
            { value: services },
            createElement(Capture, { key: id, userId: String(id) }),
          ),
        ),
      ),
    );
  }
  render(1);
  return {
    get state() {
      return state;
    },
    get migration() {
      return migration;
    },
    get packageImport() {
      return packageImport;
    },
    get tools() {
      return tools;
    },
    run: (fn: (s: typeof state) => void) => flushSync(() => fn(state)),
    render,
    entries,
    calls,
    query,
    writes: () => calls.filter((call) => call.method !== "GET"),
    async wait(done: () => boolean = () => !!state.selected) {
      const end = Date.now() + 3000;
      do {
        await delay(5);
        if (done()) return;
      } while (Date.now() < end);
      assert.fail("Skill state did not settle");
    },
  };
}

test("creation validates, preserves Markdown on errors, prevents double submit and clears drafts on account change", async (t) => {
  let success = false;
  const app = mount(t, ({ method, body }) => {
    if (method === "POST")
      return success ? ok({ ...other, ...body, version: 1 }) : fail();
  });
  await app.wait(() => !app.state.list.loading);
  app.run((s) => s.select(null));
  app.run((s) => void s.save());
  assert.ok(
    app.state.fields.name &&
      app.state.fields.slug &&
      app.state.fields.instructions,
  );
  assert.equal(app.writes().length, 0);
  app.run((s) => {
    s.edit("name", "  新技能  ");
    s.edit("slug", "new-skill");
    s.edit("instructions", markdown);
    s.toggle("enabled");
  });
  app.run((s) => {
    void s.save();
    void s.save();
  });
  await app.wait(() => !!app.state.failure);
  assert.equal(app.state.draft.instructions, markdown);
  assert.doesNotMatch(app.state.failure?.message ?? "", /private/);
  assert.equal(app.writes().length, 1);
  assert.deepEqual(app.writes()[0].body, {
    name: "新技能",
    slug: "new-skill",
    instructions: markdown,
    enabled: false,
    description: "",
    autoTrigger: false,
  });
  success = true;
  app.run((s) => void s.save());
  await app.wait(() => app.state.saved && app.state.selected?.id === other.id);
  assert.equal(app.state.draft.instructions, markdown);
  assert.equal(app.entries.size, 0);
  app.run((s) => {
    s.setSearch("技能");
    s.edit("name", "未保存");
  });
  app.render(2);
  assert.equal(app.state.list.search, "");
  assert.equal(app.state.dirty, false);
  assert.equal(app.state.selected, undefined);
  assert.deepEqual(app.state.list.skills, []);
});

test("only selected details load, later selections win, and search uses server pages without losing a draft", async (t) => {
  let release!: (value: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const app = mount(t, ({ url }) => {
    if (url.pathname.endsWith("/skills")) {
      if (url.searchParams.get("search") === "写提纲") return page([other]);
      if (url.searchParams.get("cursor")) return page([other]);
      return page([original], "page-2");
    }
    if (url.pathname.endsWith(original.id)) return late;
  });
  await app.wait(() => app.state.list.skills.length === 1);
  assert.equal(app.calls.length, 1);
  assert.equal(app.state.selectedId, undefined);
  app.run((s) => s.select(original.id));
  await app.wait(() => app.state.loading);
  assert.equal(app.calls.length, 2);
  app.run((s) => s.list.more());
  await app.wait(() => app.state.list.skills.length === 2);
  assert.equal(app.calls[2].url.searchParams.get("cursor"), "page-2");
  assert.ok(app.calls.every(({ url }) => !url.pathname.endsWith(other.id)));
  app.run((s) => s.select(other.id));
  await app.wait();
  release(ok(original));
  app.run((s) => s.edit("instructions", markdown));
  app.run((s) => s.setSearch("  写提纲 "));
  await app.wait(() => app.state.list.skills[0]?.id === other.id);
  assert.equal(app.state.selected?.id, other.id);
  assert.equal(app.state.draft.instructions, markdown);
  assert.equal(app.calls.at(-1)?.url.searchParams.has("cursor"), false);
  assert.ok(
    app.query
      .getQueryCache()
      .getAll()
      .every((q) => !JSON.stringify(q.queryKey).includes("写提纲")),
  );
  app.run((s) => s.select(original.id));
  assert.deepEqual(app.state.confirmation, {
    kind: "discard",
    target: original.id,
  });
  app.run((s) => s.dismiss());
  assert.equal(app.state.draft.instructions, markdown);
  app.run((s) => s.select(null));
  app.run((s) => s.confirm());
  assert.ok(app.state.creating);
  app.run((s) => s.cancel());
  assert.equal(app.state.selectedId, undefined);
  assert.equal(app.state.list.search, "  写提纲 ");
  assert.equal(app.state.dirty, false);
});

test("toggles use separate versioned PATCH calls, invalidate the same user's picker, and never submit draft text", async (t) => {
  let skill = original;
  let failOnce = true;
  const app = mount(t, ({ method, body }) => {
    if (method === "PATCH") {
      if (failOnce) {
        failOnce = false;
        return fail();
      }
      const { expectedVersion, ...patch } = body;
      if (expectedVersion !== skill.version) return conflict();
      skill = { ...skill, ...patch, version: skill.version + 1 };
      return ok(skill);
    }
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.edit("instructions", markdown));
  app.run((s) => void s.toggle("enabled"));
  await app.wait(() => !!app.state.failure);
  assert.ok(app.state.draft.enabled);
  const key = ["skills", "1", "picker"];
  const otherKey = ["skills", "2", "picker"];
  app.query.setQueryData(key, []);
  app.query.setQueryData(otherKey, []);
  app.run((s) => void s.toggle("enabled"));
  await app.wait(() => !app.state.draft.enabled);
  assert.ok(app.query.getQueryState(key)?.isInvalidated);
  assert.equal(app.query.getQueryState(otherKey)?.isInvalidated, false);
  app.run((s) => void s.toggle("autoTrigger"));
  await app.wait(() => app.state.draft.autoTrigger);
  assert.deepEqual(
    app.writes().map(({ body }) => body),
    [
      { expectedVersion: 4, enabled: false },
      { expectedVersion: 4, enabled: false },
      { expectedVersion: 5, autoTrigger: true },
    ],
  );
  assert.equal(skill.instructions, original.instructions);
  assert.equal(app.state.draft.instructions, markdown);
  assert.ok(app.state.dirty);
  app.run((s) => void s.save());
  await app.wait(() => app.state.saved);
  assert.equal(app.writes().at(-1)?.body.expectedVersion, 6);
  assert.equal(skill.instructions, markdown);
  assert.equal(skill.autoTrigger, true);
  assert.equal(skill.enabled, false);
});

test("duplicate slugs and version conflicts are distinguished without replacing the original editor baseline", async (t) => {
  let latest = original;
  const app = mount(t, ({ method, url }) => {
    if (method !== "GET") return conflict();
    if (url.pathname.endsWith(original.id)) return ok(latest);
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => {
    s.edit("instructions", markdown);
    s.edit("slug", other.slug);
  });
  app.run((s) => void s.save());
  await app.wait(() => !!app.state.fields.slug);
  assert.match(app.state.fields.slug!, /已存在/);
  latest = { ...original, version: 5, instructions: "新版本" };
  app.run((s) => s.edit("slug", "unique"));
  app.run((s) => void s.save());
  await app.wait(() => app.state.stale);
  assert.equal(app.state.selected?.version, 4);
  assert.equal(app.state.draft.instructions, markdown);
  app.run((s) => s.requestDelete());
  app.run((s) => void s.confirm());
  await app.wait(() => app.state.failure?.action === "delete");
  assert.equal(
    app.writes().at(-1)?.url.searchParams.get("expectedVersion"),
    "4",
  );
  assert.equal(app.state.confirmation?.kind, "delete");
  app.run((s) => s.dismiss());
  app.run((s) => s.reload());
  assert.equal(app.state.draft.instructions, markdown);
  app.run((s) => s.confirm());
  await app.wait(() => app.state.selected?.version === 5);
  assert.equal(app.state.draft.instructions, "新版本");
});

test("delete requires confirmation, preserves the dialog after failure and returns to empty after retry", async (t) => {
  let attempts = 0;
  const app = mount(t, ({ method, url }) => {
    if (method === "DELETE") return ++attempts === 1 ? fail() : ok(null);
    if (url.pathname.endsWith("/skills"))
      return page(attempts > 1 ? [] : [original]);
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.requestDelete());
  app.run((s) => s.dismiss());
  assert.equal(app.writes().length, 0);
  app.run((s) => s.requestDelete());
  app.run((s) => void s.confirm());
  await app.wait(() => app.state.failure?.action === "delete");
  assert.equal(app.state.confirmation?.kind, "delete");
  app.run((s) => void s.confirm());
  await app.wait(() => !app.state.selected && !app.state.list.skills.length);
  assert.equal(app.state.confirmation, undefined);
  assert.equal(attempts, 2);
});

test("explicit v1 import skips conflicts, retries only failures and never reimports a successful source", async (t) => {
  const third = {
    ...original,
    id: "third",
    slug: "third",
    requires: ["example.read@1"],
    optional: ["example.extra@1"],
    references: [{ path: "references/legacy.txt", content: "不应迁移" }],
    sourceVersion: "1.0",
    enabled: false,
    instructions: markdown,
    autoTrigger: true,
  };
  let failed = false;
  const app = mount(
    t,
    ({ method, body }) => {
      if (method !== "POST") return;
      if (body.slug === other.slug) return conflict();
      if (body.slug === third.slug && !failed) {
        failed = true;
        return fail();
      }
      return ok({ ...original, ...body, id: crypto.randomUUID(), version: 1 });
    },
    [original, other, third],
  );
  const source = app.entries.get(skillsStorageKey("1"));
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.edit("instructions", "未提交"));
  app.run(() => app.migration.show());
  app.run(() => app.migration.close());
  app.run(() => void app.migration.confirm());
  assert.equal(app.writes().length, 0);
  app.run(() => app.migration.show());
  app.run(() => {
    void app.migration.confirm();
    void app.migration.confirm();
  });
  await app.wait(() => !app.migration.busy && app.migration.results.size === 3);
  assert.deepEqual(
    [...app.migration.results.values()],
    ["done", "conflict", "failed"],
  );
  assert.equal(app.migration.remaining, 1);
  assert.deepEqual(
    app.writes().map((c) => c.body.slug),
    ["notes", "outline", "third"],
  );
  assert.deepEqual(app.writes()[2].body, {
    name: third.name,
    slug: third.slug,
    description: "",
    instructions: markdown,
    enabled: false,
    autoTrigger: false,
  });
  app.run(() => void app.migration.confirm());
  await app.wait(() => app.migration.results.get("third") === "done");
  assert.equal(app.migration.remaining, 0);
  app.run(() => void app.migration.confirm());
  assert.equal(app.writes().length, 4);
  assert.equal(app.state.draft.instructions, "未提交");
  assert.equal(app.entries.get(skillsStorageKey("1")), source);
  app.render(2);
  assert.equal(app.migration.remaining, 0);
  app.render(1);
  assert.equal(app.migration.remaining, 1);
  assert.equal(app.migration.open, false);
  assert.equal(app.writes().length, 4);
});

test("switching account aborts an import, stops subsequent records and ignores late responses", async (t) => {
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const app = mount(t, ({ method }) => (method === "POST" ? late : undefined), [
    original,
    other,
  ]);
  app.run(() => app.migration.show());
  app.run(() => void app.migration.confirm());
  await app.wait(() => app.writes().length === 1);
  app.render(2);
  release(ok(original));
  app.run((s) => s.select(original.id));
  await app.wait();
  assert.ok(app.writes()[0].signal?.aborted);
  assert.equal(app.writes().length, 1);
  assert.equal(app.entries.size, 1);
  assert.equal(app.migration.open, false);
  assert.equal(app.migration.results.size, 0);
});

test("stopping an ongoing batch protects later rows and keeps results available", async (t) => {
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const app = mount(t, ({ method }) => (method === "POST" ? late : undefined), [
    original,
    other,
  ]);
  app.run(() => app.migration.show());
  app.run(() => void app.migration.confirm());
  await app.wait(() => app.writes().length === 1);
  app.run(() => app.migration.close());
  release(ok(original));
  app.run((s) => s.select(original.id));
  await app.wait();
  assert.equal(app.writes().length, 1);
  assert.equal(app.migration.results.get(original.id), "failed");
  assert.equal(app.migration.results.has(other.id), false);
  assert.match(app.migration.error, /停止/);
  assert.equal(app.migration.busy, false);
});

test("a failed list or detail read is retryable and invalid search never fetches or replaces the editor", async (t) => {
  let listReads = 0;
  let detailReads = 0;
  const app = mount(t, ({ url }) => {
    if (url.pathname.endsWith("/skills"))
      return ++listReads === 1 ? fail() : page([original]);
    return ++detailReads === 1 ? fail() : ok(original);
  });
  await app.wait(() => !!app.state.list.error);
  app.run((s) => s.list.retry?.());
  await app.wait(() => app.state.list.skills.length === 1);
  app.run((s) => s.select(original.id));
  await app.wait(() => !!app.state.detailError);
  app.run((s) => s.reload());
  await app.wait();
  app.run((s) => s.edit("name", "草稿"));
  const count = app.calls.length;
  app.run((s) => s.setSearch("a".repeat(201)));
  assert.ok(app.state.list.error);
  assert.equal(app.state.list.retry, undefined);
  assert.equal(app.calls.length, count);
  assert.equal(app.state.draft.name, "草稿");
});

test("changing identity discards pending write responses, cached details and unsaved edits", async (t) => {
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const app = mount(t, ({ method }) => (method === "PATCH" ? late : undefined));
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.edit("instructions", markdown));
  app.run((s) => void s.save());
  await app.wait(() => app.writes().length === 1);
  app.render(2);
  release(ok({ ...original, instructions: markdown, version: 5 }));
  app.run((s) => s.select(original.id));
  await app.wait();
  assert.ok(app.writes()[0].signal?.aborted);
  assert.equal(app.state.draft.instructions, original.instructions);
  assert.equal(app.state.saved, false);
  assert.equal(
    app.query.getQueryCache().findAll({ queryKey: ["skills", "1"] }).length,
    0,
  );
});

test("a v1 record changed after preview needs a fresh confirmation", async (t) => {
  const app = mount(t, () => undefined, [original]);
  app.run(() => app.migration.show());
  app.entries.set(
    skillsStorageKey("1"),
    JSON.stringify({
      version: 1,
      userId: "1",
      skills: [{ ...original, instructions: "其他标签页的新内容" }],
    }),
  );
  app.run(() => void app.migration.confirm());
  assert.match(app.migration.error, /变化/);
  assert.equal(app.writes().length, 0);
});

test("directory actions pin the displayed summary revision, retain search and never fetch a detail", async (t) => {
  let current = { ...original };
  let removed = false;
  const app = mount(t, ({ method, url, body }) => {
    if (method === "PATCH") {
      const { expectedVersion, ...patch } = body;
      if (expectedVersion !== current.version) return conflict();
      current = { ...current, ...patch, version: current.version + 1 };
      return ok(current);
    }
    if (method === "DELETE") {
      removed = true;
      return ok(null);
    }
    if (url.pathname.endsWith("/skills")) return page(removed ? [] : [current]);
  });
  await app.wait(() => app.state.list.skills.length === 1);
  app.run((s) => s.setSearch("笔记"));
  await app.wait(() => !app.state.list.loading);
  const first = app.state.list.skills[0];
  app.run((s) => {
    void s.directoryAction(first, "enabled");
    void s.directoryAction(first, "enabled");
  });
  await app.wait(() => app.state.list.skills[0]?.version === 5);
  assert.equal(app.writes().length, 1);
  app.run((s) => void s.directoryAction(first, "autoTrigger"));
  await app.wait(() => !!app.state.failure);
  assert.match(app.state.failure!.message, /已更改或删除/);
  app.run((s) => void s.directoryAction(s.list.skills[0], "autoTrigger"));
  await app.wait(() => app.state.list.skills[0]?.version === 6);
  assert.deepEqual(
    app.writes().map((c) => c.body),
    [
      { expectedVersion: 4, enabled: false },
      { expectedVersion: 4, autoTrigger: true },
      { expectedVersion: 5, autoTrigger: true },
    ],
  );
  app.run((s) => void s.directoryAction(s.list.skills[0], "delete"));
  app.run((s) => s.dismiss());
  assert.equal(app.writes().length, 3);
  app.run((s) => void s.directoryAction(s.list.skills[0], "delete"));
  app.run((s) => void s.confirm());
  await app.wait(() => !app.state.busy && !app.state.list.skills.length);
  assert.equal(
    app.writes().at(-1)?.url.searchParams.get("expectedVersion"),
    "6",
  );
  assert.equal(app.state.list.search, "笔记");
  assert.equal(app.state.selectedId, undefined);
  assert.ok(
    app.calls.every(
      (call) => call.method !== "GET" || call.url.pathname.endsWith("/skills"),
    ),
  );
});

test("closing an editor or creation asks before discarding and preserves search through save", async (t) => {
  const app = mount(t, ({ method, body }) =>
    method === "POST" ? ok({ ...other, ...body, version: 1 }) : undefined,
  );
  app.run((s) => s.setSearch("整理"));
  await app.wait(() => !!app.state.list.skills.length);
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.edit("instructions", markdown));
  app.run((s) => s.cancel());
  assert.equal(app.state.confirmation?.kind, "discard");
  app.run((s) => s.dismiss());
  assert.equal(app.state.draft.instructions, markdown);
  app.run((s) => s.cancel());
  app.run((s) => s.confirm());
  assert.equal(app.state.selectedId, undefined);
  app.run((s) => s.select(null));
  app.run((s) => {
    s.edit("name", "新建");
    s.edit("slug", "new");
    s.edit("instructions", markdown);
  });
  app.run((s) => s.cancel());
  app.run((s) => s.dismiss());
  assert.ok(app.state.creating);
  app.run((s) => void s.save());
  await app.wait(() => app.state.saved);
  app.run((s) => s.cancel());
  assert.equal(app.state.list.search, "整理");
  assert.equal(app.state.selectedId, undefined);
  assert.equal(app.writes().length, 1);
});

test("closing during detail loading aborts the read and a late response cannot reopen the drawer", async (t) => {
  let release!: (value: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const app = mount(t, ({ url }) =>
    url.pathname.endsWith(original.id) ? late : undefined,
  );
  await app.wait(() => !!app.state.list.skills.length);
  app.run((s) => s.select(original.id));
  await app.wait(() => app.state.loading);
  const detail = app.calls.at(-1);
  app.run((s) => s.cancel());
  release(ok(original));
  await setImmediate();
  assert.ok(detail?.signal?.aborted);
  assert.equal(app.state.selectedId, undefined);
  assert.equal(app.state.selected, undefined);
});

const toolId = "desk.tickets.summary@1";
const available = {
  id: toolId,
  name: "只读汇总",
  description: "按授权查看汇总",
  effect: "read",
  status: "available",
} as const;
const rich = {
  ...original,
  sourceVersion: "2.1",
  instructions: "   # 原始\r\n  内容\r\n",
  requires: [toolId],
  optional: ["missing.tool@1"],
  references: [{ path: "references/notes.md", content: "原引用\r\n" }],
};

function selection() {
  const header =
    "---\nname: example\ndescription: 示例\nmetadata:\n  version: '2.1'\n---\n";
  return {
    files: [
      new File([header, rich.instructions], "SKILL.md"),
      new File(
        [
          JSON.stringify({
            schemaVersion: 1,
            requires: rich.requires,
            optional: rich.optional,
          }),
        ],
        "best.json",
      ),
    ],
    references: [new File([rich.references[0].content], "notes.md")],
  };
}

test("ordinary edits keep versioned references and declarations, while switching groups and removing the last dependency are explicit", async (t) => {
  let current: Skill = rich;
  const app = mount(t, ({ method, url, body }) => {
    if (!url.pathname.endsWith(original.id)) return;
    if (method === "PATCH") {
      const { expectedVersion, ...patch } = body;
      if (expectedVersion !== current.version) return conflict();
      current = { ...current, ...patch, version: current.version + 1 };
    }
    return ok(current);
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  assert.equal(app.state.dirty, false);
  assert.deepEqual(app.state.draft.references, rich.references);
  app.run((s) => s.edit("name", "新名称"));
  app.run((s) => void s.save());
  await app.wait(() => app.state.saved);
  const first = app.writes()[0].body;
  for (const key of ["requires", "optional", "references", "sourceVersion"])
    assert.equal(Object.hasOwn(first, key), false);
  assert.equal(first.instructions, rich.instructions);
  assert.equal(app.state.draft.sourceVersion, rich.sourceVersion);
  assert.deepEqual(app.state.draft.optional, rich.optional);
  const assign = (choice: "none" | "optional" | "requires") =>
    app.run((s) =>
      s.editTools(changeDependency(s.draft, available, toolId, choice)),
    );
  assign("optional");
  assert.ok(app.state.dirty);
  assign("requires");
  assert.equal(app.state.dirty, false);
  assign("optional");
  app.run((s) => void s.save());
  await app.wait(() => app.state.selected?.version === 6);
  assert.deepEqual(app.writes()[1].body.requires, []);
  assert.deepEqual(app.writes()[1].body.optional, ["missing.tool@1", toolId]);
  assign("none");
  app.run((s) =>
    s.editTools(changeDependency(s.draft, undefined, "missing.tool@1", "none")),
  );
  app.run((s) => void s.save());
  await app.wait(() => app.state.selected?.version === 7);
  assert.deepEqual(app.writes()[2].body.optional, []);
  assert.deepEqual(app.state.draft.references, rich.references);
  assert.equal(app.state.draft.sourceVersion, rich.sourceVersion);
});

test("stale tool edits retain the original revision and draft until confirmed discard", async (t) => {
  const app = mount(t, ({ method, url }) => {
    if (method === "PATCH") return conflict();
    if (url.pathname.endsWith(original.id)) return ok(rich);
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.editTools({ requires: [], optional: [toolId] }));
  app.run((s) => void s.save());
  await app.wait(() => app.state.stale);
  assert.equal(app.state.selected?.version, original.version);
  assert.deepEqual(app.state.draft.optional, [toolId]);
  app.run((s) => s.reload());
  assert.equal(app.state.confirmation?.kind, "reload");
  app.run((s) => s.dismiss());
  assert.ok(app.state.dirty);
  assert.deepEqual(app.state.draft.references, rich.references);
  app.run((s) => s.select(other.id));
  app.run((s) => s.confirm());
  await app.wait(() => app.state.selected?.id === other.id);
  assert.equal(app.state.draft.references, undefined);
  assert.equal(app.state.draft.optional, undefined);
});

test("tool catalog retries per account, drops stale grants on errors and ignores hidden or unavailable additions", async (t) => {
  let reply = () => fail();
  const app = mount(
    t,
    ({ url }) => {
      if (url.pathname === "/api/agent/skill-tools") return reply();
    },
    [],
    true,
  );
  app.run((s) => s.select(original.id));
  await app.wait(() => app.tools.failed && !!app.state.selected);
  app.run((s) => s.edit("name", "未保存"));
  assert.deepEqual(app.tools.items, []);
  reply = () => ok({ list: [available] });
  app.run(() => app.tools.refresh());
  await app.wait(() => app.tools.items.length === 1);
  const empty = { requires: [], optional: [] };
  for (const status of [
    "forbidden",
    "disabled",
    "unavailable",
    "disconnected",
  ] as const)
    assert.deepEqual(
      changeDependency(empty, { ...available, status }, toolId, "requires"),
      empty,
    );
  assert.deepEqual(
    changeDependency(empty, undefined, toolId, "requires"),
    empty,
  );
  assert.deepEqual(
    changeDependency(empty, available, "desk.tickets.summary@2", "requires"),
    empty,
  );
  assert.deepEqual(changeDependency(empty, available, toolId, "optional"), {
    requires: [],
    optional: [toolId],
  });
  reply = () => ok({ list: [available, available] });
  app.run(() => app.tools.refresh());
  await app.wait(() => app.tools.failed);
  assert.deepEqual(app.tools.items, []);
  assert.equal(app.state.draft.name, "未保存");
  reply = () => ok({ list: [] });
  app.render(2);
  await app.wait(() => !app.tools.loading && !app.tools.failed);
  assert.deepEqual(app.tools.items, []);
  assert.equal(app.query.getQueryData(["skills", "1", "tools"]), undefined);
  assert.equal(app.writes().length, 0);
});

test("local package preview, cancel and replacement never post until the current preview is confirmed exactly once", async (t) => {
  const app = mount(t, ({ method, body }) => {
    if (method === "POST") return ok({ ...other, ...body, version: 1 });
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run((s) => s.edit("instructions", "保留未提交的输入"));
  const reads = app.calls.length;
  app.run(() => void app.packageImport.choose(selection()));
  await app.wait(() => !!app.packageImport.preview);
  const staleConfirm = app.packageImport.confirm;
  app.run(() => app.packageImport.cancel());
  app.run(() => void staleConfirm());
  app.run(() => void app.packageImport.choose({ files: [] }));
  await app.wait(() => !!app.packageImport.error);
  assert.equal(app.packageImport.preview, undefined);
  app.run(() => void app.packageImport.choose(selection()));
  await app.wait(() => !!app.packageImport.preview);
  app.run(() => void staleConfirm());
  assert.equal(app.calls.length, reads);
  assert.equal(app.entries.size, 0);
  const reviewed = app.packageImport.preview!.draft;
  assert.deepEqual(reviewed.references, rich.references);
  assert.deepEqual(reviewed.requires, rich.requires);
  assert.equal(reviewed.autoTrigger, false);
  assert.equal(reviewed.instructions, rich.instructions);
  app.run(() => {
    void app.packageImport.confirm();
    void app.packageImport.confirm();
  });
  await app.wait(() => app.packageImport.done);
  assert.deepEqual(
    app.writes().map((call) => call.body),
    [reviewed],
  );
  assert.equal(app.state.draft.instructions, "保留未提交的输入");
  assert.equal(app.state.selected?.version, original.version);
  assert.equal(app.entries.size, 0);
});

test("package conflicts never overwrite a skill or disclose diagnostics, and an account switch cancels a pending POST", async (t) => {
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let attempts = 0;
  const app = mount(t, ({ method }) => {
    if (method === "POST") return ++attempts === 1 ? conflict() : late;
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run(() => void app.packageImport.choose(selection()));
  await app.wait(() => !!app.packageImport.preview);
  app.run(() => void app.packageImport.confirm());
  await app.wait(() => !!app.packageImport.error);
  assert.match(app.packageImport.error, /未覆盖/);
  assert.doesNotMatch(app.packageImport.error, /private/);
  assert.deepEqual(
    app.packageImport.preview?.draft.references,
    rich.references,
  );
  app.run(() => void app.packageImport.choose(selection()));
  await app.wait(() => !!app.packageImport.preview);
  app.run(() => void app.packageImport.confirm());
  await app.wait(() => app.writes().length === 2);
  app.render(2);
  release(ok(rich));
  app.run((s) => s.select(original.id));
  await app.wait();
  assert.ok(app.writes()[1].signal?.aborted);
  assert.deepEqual(
    app.writes().map((call) => call.method),
    ["POST", "POST"],
  );
  assert.equal(app.packageImport.preview, undefined);
  assert.equal(app.packageImport.done, false);
  assert.equal(app.packageImport.error, "");
});

test("a late file read cannot replace a newer preview or survive an account switch", async (t) => {
  const app = mount(t, () => undefined);
  app.run((s) => s.select(original.id));
  await app.wait();
  const first = selection();
  let release!: (bytes: ArrayBuffer) => void;
  const late = new Promise<ArrayBuffer>((resolve) => {
    release = resolve;
  });
  const bytes = await first.files[0].arrayBuffer();
  t.mock.method(first.files[0], "arrayBuffer", () => late);
  const nextRead = t.mock.method(first.files[1], "arrayBuffer");
  app.run(() => void app.packageImport.choose(first));
  app.run(
    () =>
      void app.packageImport.choose({
        files: [
          new File(
            ["---\nname: fresh\ndescription: 新\n---\n原文"],
            "SKILL.md",
          ),
        ],
      }),
  );
  await app.wait(() => !!app.packageImport.preview);
  release(bytes);
  await setImmediate();
  assert.equal(nextRead.mock.callCount(), 0);
  assert.equal(app.packageImport.preview?.draft.slug, "fresh");
  const stale = app.packageImport.confirm;
  app.render(2);
  app.run(() => void stale());
  assert.equal(app.writes().length, 0);
  assert.equal(app.packageImport.preview, undefined);
});

test("an oversized HTTP request reports the service limit and keeps the reviewed local text", async (t) => {
  const app = mount(t, ({ method }) => {
    if (method === "POST") return new Response("private body", { status: 413 });
  });
  app.run((s) => s.select(original.id));
  await app.wait();
  app.run(() => void app.packageImport.choose(selection()));
  await app.wait(() => !!app.packageImport.preview);
  app.run(() => void app.packageImport.confirm());
  await app.wait(() => !!app.packageImport.error);
  assert.match(app.packageImport.error, /大小限制/);
  assert.doesNotMatch(app.packageImport.error, /private/);
  assert.equal(
    app.packageImport.preview?.draft.instructions,
    rich.instructions,
  );
  assert.equal(app.writes().length, 1);
});

test("switching accounts aborts a pending tool check and a late response cannot enable the new account", async (t) => {
  let release!: (response: Response) => void;
  const late = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let first = true;
  const app = mount(
    t,
    ({ url }) => {
      if (url.pathname !== "/api/agent/skill-tools") return;
      if (!first) return ok({ list: [] });
      first = false;
      return late;
    },
    [],
    true,
  );
  await app.wait(() => app.tools.loading && !first);
  const initial = app.calls.find((call) =>
    call.url.pathname.endsWith("/skill-tools"),
  );
  app.render(2);
  release(ok({ list: [available] }));
  await app.wait(() => !app.tools.loading);
  assert.equal(initial?.signal?.aborted, true);
  assert.deepEqual(app.tools.items, []);
  assert.equal(app.query.getQueryData(["skills", "1", "tools"]), undefined);
});
