import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { workbenchLayoutSchema, type CodeGuideSummary } from "@best/contracts";
import type {
  LocalSnapshot,
  LocalTask,
  WorkbenchLayout,
} from "@best/desktop-sdk";
import {
  addTool,
  browserWindowEvent,
  cloudScope,
  dockMenuIntent,
  createGuideTab,
  emptyGroup,
  previewTab,
  pruneGroups,
  reorderTools,
  removeTools,
  restoreGroups,
  saveGroups,
  selectTool,
  type ToolGroup,
  type ToolTab,
} from "../../../../../src/renderer/src/workbench/tool-groups";

const projectId = randomUUID();
const other = randomUUID();
const target = { kind: "file", path: "src/main.ts" } as const;
const home = { id: "home", kind: "home", projectId } as const;
const files = { id: "files", kind: "files", projectId } as const;

function task(
  value: {
    conversationId?: string;
    projectId?: string;
    prompt?: string;
    agentId?: LocalTask["agentId"];
    status?: LocalTask["status"];
    guideSummaries?: LocalTask["guideSummaries"];
  } = {},
): LocalTask {
  return {
    id: randomUUID(),
    conversationId: value.conversationId ?? randomUUID(),
    projectId: value.projectId ?? projectId,
    modelId: "model",
    agentId: value.agentId ?? "claude",
    prompt: value.prompt ?? "hello",
    createdAt: 0,
    status: value.status ?? "completed",
    events: [],
    changes: [],
    ...(value.guideSummaries && { guideSummaries: value.guideSummaries }),
  };
}

function guideSummary(value: Partial<CodeGuideSummary> = {}): CodeGuideSummary {
  return {
    id: randomUUID(),
    title: value.title ?? "guide",
    steps: value.steps ?? 2,
    files: value.files ?? 3,
  };
}

function snapshot(layout?: WorkbenchLayout): LocalSnapshot {
  return {
    userId: 1,
    revision: 0,
    agents: [],
    tasks: [],
    activeProjectId: projectId,
    projects: [projectId, other].map((id) => ({
      id,
      name: "same-name",
      kind: "folder",
      authorized: true,
      favorite: false,
      lastOpenedAt: 0,
    })),
    layout,
  };
}

it("replaces the launcher in place and focuses a duplicate preview without merging distinct diffs", () => {
  const file = previewTab(projectId, target);
  const diff = previewTab(projectId, {
    kind: "diff",
    path: target.path,
    stage: "staged",
  });
  const before = addTool(addTool(emptyGroup, home), files);
  const opened = addTool(before, file, home.id);
  expect(opened.tabs).toEqual([file, files]);
  expect(opened.active).toBe(file.id);
  const withDiff = addTool(opened, diff);
  const again = addTool(
    addTool(withDiff, home),
    previewTab(projectId, target),
    home.id,
  );
  expect(again.tabs).toEqual([file, files, diff]);
  expect(again.active).toBe(file.id);
  expect(before.tabs).toEqual([home, files]);
});

it("opens a fresh side chat without reusing another draft or a live conversation in the same project", () => {
  const first = { kind: "side", id: "one", projectId, conversationId: randomUUID() } as const;
  const second = { kind: "side", id: "two", projectId } as const;
  const third = { ...second, id: "three" };
  const group = addTool(addTool(addTool(emptyGroup, first), second), third);
  expect(group.tabs).toEqual([first, second, third]);
  expect(group.active).toBe(third.id);
});

it("reuses a bound side conversation tab after switching away and keeps drafts separate", () => {
  const conversationId = randomUUID();
  const side = { kind: "side", id: "bound", projectId, conversationId } as const;
  const summary = { id: "info", kind: "info", projectId } as const;
  const opened = addTool(addTool(emptyGroup, side), summary);
  const reopened = addTool(
    opened,
    { kind: "side", id: "another", projectId, conversationId },
  );
  expect(reopened.tabs.map((tab) => tab.id)).toEqual([side.id, summary.id]);
  expect(reopened.active).toBe(side.id);
  const foreign = addTool(reopened, {
    kind: "side",
    id: "foreign",
    projectId: other,
    conversationId,
  });
  expect(foreign.tabs.map((tab) => tab.id)).toEqual([
    side.id,
    summary.id,
    "foreign",
  ]);
  const draftA = { kind: "side", id: "draft-a", projectId } as const;
  const draftB = { kind: "side", id: "draft-b", projectId } as const;
  const drafts = addTool(addTool(foreign, draftA), draftB);
  expect(drafts.tabs.map((tab) => tab.id)).toEqual([
    side.id,
    summary.id,
    "foreign",
    draftA.id,
    draftB.id,
  ]);
  expect(drafts.active).toBe(draftB.id);
});

it("swaps split panes, promotes the remaining one on close and hides an empty group", () => {
  const split = {
    ...addTool(addTool(emptyGroup, home), files),
    split: home.id,
  };
  const swapped = selectTool(split, home.id);
  expect(swapped).toMatchObject({ active: home.id, split: files.id });
  const single = removeTools(swapped, [home.id]);
  expect(single.active).toBe(files.id);
  expect(single.split).toBeUndefined();
  expect(single.open).toBe(true);
  expect(removeTools(single, [files.id])).toMatchObject({
    tabs: [],
    active: "",
    open: false,
  });
});

it("detaches a split page and docks the live page in its old slot without another navigation", () => {
  const pageId = randomUUID();
  const page = { id: pageId, kind: "browser", projectId, url: "https://example.test/first", title: "Initial" } as const;
  const source = { ...emptyGroup, tabs: [home, page, files], active: pageId, split: files.id, open: true };
  const groups = { [projectId]: source, [other]: emptyGroup };
  const event = { pageId, projectId };
  const existing = browserWindowEvent(groups, { ...event, op: "dock" });
  expect(existing[projectId].tabs[1]).not.toHaveProperty("url");
  const out = browserWindowEvent(groups, { ...event, op: "detached" });
  expect(out[projectId].tabs).toEqual([home, files]);
  expect(out[projectId].active).toBe(files.id);
  expect(out[projectId].split).toBeUndefined();
  expect(out[other]).toBe(emptyGroup);
  expect(JSON.stringify(saveGroups(out, projectId, 200))).not.toContain(pageId);
  expect(browserWindowEvent(out, { ...event, op: "detached" })).toBe(out);
  expect(browserWindowEvent(out, { ...event, op: "dock", projectId: other })).toBe(out);

  const back = browserWindowEvent(out, { ...event, op: "dock", title: "Live title" });
  expect(back[projectId]).toMatchObject({ active: pageId, split: files.id, open: true });
  expect(back[projectId].tabs).toEqual([
    home, { id: pageId, projectId, kind: "browser", title: "Live title", restoreId: pageId }, files,
  ]);
  expect(back[projectId].detached).toBeUndefined();
  expect(source.tabs[1]).toBe(page);
  expect(browserWindowEvent(back, { ...event, op: "dock" })[projectId].tabs).toHaveLength(3);
  expect(browserWindowEvent(back, { ...event, op: "closed" })).toBe(back);
});

it("returns a private page to a closed empty cloud group and never stores it in a layout", () => {
  const pageId = randomUUID();
  const event = { pageId, projectId: cloudScope };
  const tab = { id: pageId, kind: "browser", privateMode: true, title: "Hidden" } as const;
  const initial = { [cloudScope]: addTool(emptyGroup, tab) };
  const out = browserWindowEvent(initial, { ...event, op: "detached" });
  expect(out[cloudScope]).toMatchObject({ tabs: [], active: "", open: false });
  const restored = browserWindowEvent(out, { ...event, op: "dock" });
  expect(restored[cloudScope]).toEqual({ ...initial[cloudScope], tabs: [{ ...tab, restoreId: pageId }] });
  for (const groups of [out, restored]) {
    const saved = JSON.stringify(saveGroups(groups, cloudScope, 320));
    expect(saved).not.toContain("Hidden");
    expect(saved).not.toContain(pageId);
  }
  const closed = browserWindowEvent(out, { ...event, op: "closed" });
  expect(closed[cloudScope].tabs).toEqual([]);
  expect(closed[cloudScope].detached).toBeUndefined();
});

it("preserves edits to other tools while floating and accepts a popup from the detached window", () => {
  const pageId = randomUUID();
  const event = { pageId, projectId };
  const tab = { id: pageId, kind: "browser", projectId } as const;
  const start = { [projectId]: { ...emptyGroup, tabs: [home, tab, files], open: true, active: files.id } };
  const out = browserWindowEvent(start, { ...event, op: "detached" });
  const moved = reorderTools(out[projectId], files.id, home.id);
  const back = browserWindowEvent({ [projectId]: moved }, { ...event, op: "dock" });
  expect(back[projectId].tabs.map((item) => item.id)).toEqual([pageId, files.id, home.id]);
  const popup = randomUUID();
  const added = browserWindowEvent(back, { op: "dock", projectId, pageId: popup, privateMode: true });
  expect(added[projectId].tabs.at(-1)).toEqual({
    id: popup, kind: "browser", restoreId: popup, privateMode: true, projectId,
  });
  expect(added[projectId].active).toBe(popup);
  for (const op of ["dragStart", "dragEnd"] as const)
    expect(browserWindowEvent(added, { ...event, op })).toBe(added);
  expect(browserWindowEvent(added, { ...event, pageId: files.id, op: "detached" })).toBe(added);
});

it("keeps detached slots intact when opening settings and docks returned pages without replaying a URL", () => {
  const id = randomUUID();
  const event = { projectId, pageId: id };
  const tab = { id, kind: "browser", projectId, url: "https://example.test" } as const;
  const original = { [projectId]: addTool(emptyGroup, tab), [other]: emptyGroup };
  const out = browserWindowEvent(original, { ...event, op: "detached" });
  expect(out[projectId]).toMatchObject({ open: false, active: "", tabs: [] });
  expect(browserWindowEvent(out, { ...event, op: "settings" })).toBe(out);
  const popup = randomUUID();
  const child = { projectId, pageId: popup };
  expect(browserWindowEvent(out, { ...child, op: "settings" })).toBe(out);
  const docked = browserWindowEvent(out, { ...child, op: "dock", intent: "review" });
  expect(docked[projectId]).toMatchObject({ active: popup, open: true });
  expect(docked[projectId].tabs).toEqual([{ kind: "browser", id: popup, projectId, restoreId: popup }]);
  expect(docked[projectId].detached).toEqual(out[projectId].detached);
  const last = browserWindowEvent(docked, { ...event, op: "dock", intent: "quote" });
  expect(last[projectId].active).toBe(id);
  expect(last[projectId].tabs.map(t => t.id)).toEqual([id, popup]);
  expect(last[projectId].detached).toBeUndefined();
  expect(last[other]).toBe(original[other]);
  expect(JSON.stringify(saveGroups(last, projectId, 200))).not.toMatch(/intent|example\.test/);
});

it("only offers the menu to the current account, chat, project and active docked page", () => {
  const pageId = randomUUID();
  const event = { pageId, projectId, op: "dock" } as const;
  const group = browserWindowEvent({}, event)[projectId];
  const target = { userId: 1, chatKey: "chat", scope: projectId, group };
  const prompt = { pageId, projectId, userId: 1, chatKey: "chat", intent: "quote" } as const;
  for (const intent of ["quote", "review", "share"] as const)
    expect(dockMenuIntent({ ...prompt, intent }, target)).toBe(intent);
  for (const change of [
    { userId: 2 }, { chatKey: "another" }, { scope: other },
    { group: { ...group, open: false } }, { group: addTool(group, home) },
    { group: removeTools(group, [pageId]) },
  ]) expect(dockMenuIntent(prompt, { ...target, ...change })).toBeUndefined();
  const priv = { ...target, group: browserWindowEvent({}, { ...event, privateMode: true })[projectId] };
  expect(dockMenuIntent({ ...prompt, intent: "share" }, priv)).toBeUndefined();
  expect(dockMenuIntent({ ...prompt, intent: "review" }, priv)).toBeUndefined();
  expect(dockMenuIntent(prompt, priv)).toBe("quote");
});

it("repositions the existing preview and restores folder and line references only under their project", () => {
  const first = previewTab(projectId, { ...target, line: 82 });
  const folder = previewTab(projectId, { kind: "folder", path: "src" });
  const old = addTool(addTool(emptyGroup, first), folder);
  const revised = { ...target, line: 2001, column: 4 };
  const next = addTool(old, previewTab(projectId, revised));
  expect(next.active).toBe(first.id);
  expect(next.tabs).toEqual([{ ...first, target: revised }, folder]);
  expect(old.tabs[0]).toMatchObject({ target: { line: 82 } });
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: next }, projectId, 200),
  );
  const restored = restoreGroups(snapshot(saved));
  expect(restored[projectId].tabs).toMatchObject([
    { kind: "preview", target: revised },
    { kind: "preview", target: { kind: "folder", path: "src" } },
  ]);
  const removed = snapshot(saved);
  removed.projects = removed.projects.filter((p) => p.id !== projectId);
  expect(restoreGroups(removed)).toEqual({});
});

it("migrates only valid project previews from mixed legacy tabs and reopens the active project's tools", () => {
  const layout: WorkbenchLayout = {
    tabs: [
      { kind: "cloud", conversationId: randomUUID() },
      { kind: "local", conversationId: randomUUID() },
      { kind: "preview", projectId, target },
      { kind: "preview", projectId: other, target },
      { kind: "preview", projectId: randomUUID(), target },
    ],
    side: "changes",
    width: 360,
    height: 240,
  };
  const groups = restoreGroups(snapshot(layout));
  expect(Object.keys(groups).sort()).toEqual([projectId, other].sort());
  expect(groups[projectId].tabs.map((t) => t.kind)).toEqual([
    "preview",
    "changes",
  ]);
  expect(groups[projectId].active).toBe(groups[projectId].tabs[1].id);
  expect(groups[other].tabs).toEqual([
    expect.objectContaining({ kind: "preview", projectId: other, target }),
  ]);
  expect(groups[other].open).toBe(false);
  expect(saveGroups(groups, projectId, layout.height).tabs).toEqual([]);
});

it("restores a split by safe references only, stripping URL, page title, draft and shell state", () => {
  const terminal: ToolTab = {
    kind: "terminal",
    projectId,
    id: "shell",
    title: "private shell",
    sessionId: randomUUID(),
    terminalId: randomUUID(),
    phase: "running",
  };
  const group: ToolGroup = {
    tabs: [
      home,
      terminal,
      { kind: "side", id: "side", projectId, title: "private draft" },
      {
        kind: "browser",
        id: "page",
        projectId,
        title: "private title",
        url: "https://example.test/private",
      },
      files,
    ],
    open: true,
    active: files.id,
    split: "page",
    ratio: 430,
  };
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: group }, projectId, 200),
  );
  expect(saved.toolGroups).toEqual([
    {
      projectId,
      open: true,
      ratio: 430,
      active: 1,
      split: 0,
      tools: [{ kind: "browser" }, { kind: "files" }],
    },
  ]);
  const restored = restoreGroups(snapshot(saved))[projectId];
  expect(restored.active).toBe(restored.tabs[1].id);
  expect(restored.split).toBe(restored.tabs[0].id);
  const revoked = snapshot();
  revoked.projects[0].authorized = false;
  const remaining = pruneGroups({ [projectId]: group }, revoked);
  expect(remaining[projectId].tabs.map((t) => t.kind)).toEqual([
    "home",
    "browser",
    "files",
  ]);
});

it("reserves room for the active scope before retaining at most 40 tools across groups", () => {
  const previews = Array.from({ length: 40 }, (_, i) =>
    previewTab(projectId, { kind: "file", path: "file-" + i + ".ts" }),
  );
  const groups = {
    [projectId]: {
      ...emptyGroup,
      tabs: previews,
      active: previews[39].id,
      open: true,
    },
    [cloudScope]: addTool(emptyGroup, { kind: "info", id: "cloud-info" }),
  };
  const saved = workbenchLayoutSchema.parse(
    saveGroups(groups, cloudScope, 200),
  );
  const restored = restoreGroups(snapshot(saved));
  expect(restored[cloudScope].tabs[0].kind).toBe("info");
  expect(restored[projectId].tabs).toHaveLength(39);
  expect(restored[projectId].active).toBe(restored[projectId].tabs[38].id);
});

it("keeps split tabs, restores ordinary browser UUIDs and excludes private pages from the durable layout", () => {
  const id = randomUUID();
  const privateId = randomUUID();
  const group: ToolGroup = {
    tabs: [
      {
        kind: "browser",
        id,
        projectId,
        title: "普通标题",
        url: "https://example.test/page",
      },
      {
        kind: "browser",
        id: privateId,
        projectId,
        title: "无痕标题",
        url: "https://example.test/private",
        privateMode: true,
      },
      files,
    ],
    open: true,
    active: privateId,
    split: id,
    ratio: 420,
  };
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: group }, projectId, 300),
  );
  expect(saved.toolGroups).toEqual([
    {
      projectId,
      ratio: 420,
      open: true,
      active: 1,
      split: 0,
      tools: [{ kind: "browser", restoreId: id }, { kind: "files" }],
    },
  ]);
  const serialized = JSON.stringify(saved);
  expect(serialized).not.toContain(privateId);
  expect(serialized).not.toContain("无痕");
  expect(serialized).not.toContain("example.test");
  const restored = restoreGroups(snapshot(saved))[projectId];
  expect(restored.tabs).toMatchObject([
    { kind: "browser", id, restoreId: id, projectId },
    { kind: "files" },
  ]);
  expect(restored.tabs[0]).not.toHaveProperty("url");
  expect(restored.tabs[0]).not.toHaveProperty("title");
  expect(restored.tabs[0]).not.toHaveProperty("privateMode");
  expect(restored.active).toBe(restored.tabs[1].id);
  expect(restored.split).toBe(restored.tabs[0].id);
});

it("restores a bound side conversation with a derived title and keeps unbound drafts out of the layout", () => {
  const conversationId = randomUUID();
  const group: ToolGroup = {
    tabs: [
      {
        kind: "side",
        id: "bound",
        projectId,
        conversationId,
        title: "private title",
      },
      { kind: "side", id: "draft", projectId, title: "private draft" },
      files,
    ],
    open: true,
    active: "bound",
    split: "draft",
    ratio: 400,
  };
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: group }, projectId, 200),
  );
  expect(saved.toolGroups?.[0].tools).toEqual([
    { kind: "side", conversationId },
    { kind: "files" },
  ]);
  const serialized = JSON.stringify(saved);
  expect(serialized).not.toContain("private title");
  expect(serialized).not.toContain("private draft");
  const state = snapshot(saved);
  state.tasks = [
    task({ conversationId, prompt: "first \u0000prompt " + "x".repeat(60) }),
  ];
  const restored = restoreGroups(state)[projectId];
  expect(restored.tabs).toEqual([
    {
      id: restored.tabs[0].id,
      kind: "side",
      projectId,
      conversationId,
      title: "first  prompt " + "x".repeat(18),
    },
    { id: restored.tabs[1].id, kind: "files", projectId },
  ]);
  expect(restored.active).toBe(restored.tabs[0].id);
  expect(restored.split).toBeUndefined();
});

it("rejects side conversations bound to another project, missing sessions or retired agents", () => {
  const foreign = randomUUID();
  const missing = randomUUID();
  const retired = randomUUID();
  const saved = workbenchLayoutSchema.parse({
    tabs: [],
    side: "hidden",
    width: 360,
    height: 200,
    toolGroups: [
      {
        projectId,
        open: true,
        ratio: 400,
        active: 2,
        tools: [
          { kind: "side", conversationId: foreign },
          { kind: "side", conversationId: missing },
          { kind: "side", conversationId: retired },
          { kind: "files" },
        ],
      },
    ],
  });
  const state = snapshot(saved);
  state.tasks = [
    task({ conversationId: foreign, projectId: other }),
    task({ conversationId: retired, agentId: "best-local" }),
  ];
  const restored = restoreGroups(state)[projectId];
  expect(restored.tabs).toEqual([
    expect.objectContaining({ kind: "files", projectId }),
  ]);
  expect(restored.active).toBe(restored.tabs[0].id);
  const pruned = pruneGroups(
    {
      [projectId]: {
        ...emptyGroup,
        open: true,
        tabs: [
          { kind: "side", id: "foreign", projectId, conversationId: foreign },
          { kind: "side", id: "missing", projectId, conversationId: missing },
          files,
        ],
        active: "foreign",
      },
    },
    state,
  );
  expect(pruned[projectId].tabs).toEqual([files]);
  expect(pruned[projectId].active).toBe(files.id);
});

it("shares the computer pane with files and never persists it", () => {
  const computer = { id: randomUUID(), kind: "computer", projectId } as const;
  const group = addTool(addTool(emptyGroup, files), computer);
  const reopened = addTool(group, { ...computer, id: randomUUID() });
  expect(reopened.tabs).toEqual([files, computer]);
  expect(reopened.active).toBe(computer.id);
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: reopened }, projectId, 200),
  );
  expect(saved.toolGroups?.[0].tools).toEqual([{ kind: "files" }]);
  const restored = restoreGroups(snapshot(saved))[projectId];
  expect(restored.tabs.map((tab) => tab.kind)).toEqual(["files"]);
});

it("keeps distinct bound guides in one group and reuses a guide tab with its reading position", () => {
  const conversationId = randomUUID();
  const taskId = randomUUID();
  const first = guideSummary({ title: "first guide" });
  const second = guideSummary({ title: "second guide" });
  const a = addTool(
    emptyGroup,
    createGuideTab(projectId, conversationId, taskId, first),
  );
  const both = addTool(
    a,
    createGuideTab(projectId, conversationId, taskId, second),
  );
  expect(both.tabs).toEqual([a.tabs[0], both.tabs[1]]);
  expect(both.tabs[0]).toMatchObject({ guideId: first.id, title: "first guide" });
  expect(both.tabs[1]).toMatchObject({ guideId: second.id, title: "second guide" });
  expect(both.active).toBe(both.tabs[1].id);
  const firstId = both.tabs[0].id;
  const secondId = both.tabs[1].id;
  const position = { step: 1, file: 2, mode: "after", note: 3 } as const;
  const group = {
    ...selectTool(both, firstId),
    tabs: both.tabs.map((tab) =>
      tab.id === firstId ? { ...tab, position } : tab,
    ),
  };
  const reopened = addTool(
    group,
    createGuideTab(projectId, conversationId, taskId, first),
  );
  expect(reopened.tabs).toHaveLength(2);
  expect(reopened.tabs.map((tab) => tab.id)).toEqual([firstId, secondId]);
  expect(reopened.active).toBe(firstId);
  expect(reopened.tabs[0]).toMatchObject({ position });
  const firstAgain = selectTool(
    addTool(reopened, group.tabs[0]),
    firstId,
  );
  expect(firstAgain.active).toBe(firstId);
  const switched = selectTool(firstAgain, secondId);
  expect(switched.tabs).toHaveLength(2);
  expect(switched.active).toBe(secondId);
  expect(switched.tabs[0]).toMatchObject({ position });
});

it("restores guides from task summaries without persisting titles or code and drops stale ones", () => {
  const conversationId = randomUUID();
  const t: LocalTask = task({
    conversationId,
    guideSummaries: [
      guideSummary({ title: "PRIVATE TITLE" }),
      guideSummary({ title: "SECOND TITLE" }),
    ],
  });
  const [s1, s2] = t.guideSummaries ?? [];
  const pos1 = { step: 2, file: 1, mode: "before", note: 4 } as const;
  const pos2 = { step: 1, file: 0, mode: "after", note: 5 } as const;
  const g1 = {
    ...createGuideTab(projectId, conversationId, t.id, s1),
    title: "PRIVATE TITLE",
    position: pos1,
  };
  const g2 = {
    ...createGuideTab(projectId, conversationId, t.id, s2),
    title: "SECOND TITLE",
    position: pos2,
  };
  const draft = {
    ...createGuideTab(projectId, conversationId),
    id: "draft",
  };
  const group: ToolGroup = {
    tabs: [g1, draft as ToolTab, g2],
    open: true,
    active: g1.id,
    ratio: 400,
  };
  const saved = workbenchLayoutSchema.parse(
    saveGroups({ [projectId]: group }, projectId, 200),
  );
  expect(saved.toolGroups).toEqual([
    {
      projectId,
      ratio: 400,
      open: true,
      active: 0,
      tools: [
        {
          kind: "guide",
          taskId: t.id,
          guideId: s1.id,
          position: pos1,
        },
        {
          kind: "guide",
          taskId: t.id,
          guideId: s2.id,
          position: pos2,
        },
      ],
    },
  ]);
  const draftSaved = workbenchLayoutSchema.parse(
    saveGroups(
      { [projectId]: { ...group, active: draft.id } },
      projectId,
      200,
    ),
  );
  expect(draftSaved.toolGroups?.[0]).toMatchObject({
    open: true,
    active: 1,
  });
  expect(draftSaved.toolGroups?.[0].tools).toEqual(
    saved.toolGroups?.[0].tools,
  );
  const serialized = JSON.stringify(saved);
  expect(serialized).not.toContain("PRIVATE TITLE");
  expect(serialized).not.toContain("SECOND TITLE");

  const state = snapshot(saved);
  state.tasks = [t];
  const restored = restoreGroups(state)[projectId];
  expect(restored.tabs).toMatchObject([
    {
      kind: "guide",
      projectId,
      conversationId,
      taskId: t.id,
      guideId: s1.id,
      title: "PRIVATE TITLE",
      position: { step: 2, file: 1, mode: "before", note: 4 },
    },
    {
      kind: "guide",
      projectId,
      conversationId,
      taskId: t.id,
      guideId: s2.id,
      title: "SECOND TITLE",
      position: { step: 1, file: 0, mode: "after", note: 5 },
    },
  ]);
  expect(restored.active).toBe(restored.tabs[0].id);

  const missing = snapshot(saved);
  const foreign = task({
    conversationId,
    projectId: other,
    guideSummaries: [s1, s2],
  });
  missing.tasks = [foreign];
  expect(restoreGroups(missing)[projectId].tabs).toEqual([]);
  const running = snapshot(saved);
  running.tasks = [{ ...t, status: "running" }];
  expect(restoreGroups(running)[projectId].tabs).toEqual([]);

  const staleId = randomUUID();
  const draftId = randomUUID();
  const prunedStale = pruneGroups(
    {
      [projectId]: {
        ...emptyGroup,
        tabs: [
          {
            ...createGuideTab(projectId, conversationId, t.id, s1),
            id: staleId,
            guideId: randomUUID(),
          },
          {
            ...createGuideTab(projectId, conversationId, t.id, s1),
            id: "bound",
          },
          { ...createGuideTab(projectId, conversationId), id: draftId },
          files,
        ],
        active: staleId,
        open: true,
      },
    },
    state,
  )[projectId];
  expect(prunedStale.tabs.map((tab) => tab.id)).toEqual([
    "bound",
    draftId,
    files.id,
  ]);
  expect(prunedStale.active).toBe("bound");

  const revokedState = snapshot(saved);
  revokedState.projects[0].authorized = false;
  const live = restoreGroups(state)[projectId];
  const pruned = pruneGroups({ [projectId]: live }, revokedState)[projectId];
  expect(pruned.tabs).toEqual([]);
  expect(pruned.open).toBe(false);
  const unbound = createGuideTab(projectId, conversationId);
  const prunedUnbound = pruneGroups(
    { [projectId]: { ...emptyGroup, tabs: [unbound], active: unbound.id } },
    revokedState,
  )[projectId];
  expect(prunedUnbound.tabs).toEqual([]);
  expect(prunedUnbound.open).toBe(false);
});
