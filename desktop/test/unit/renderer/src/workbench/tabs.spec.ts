import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { workbenchLayoutSchema } from "@best/contracts";
import { sessionList } from "../../../../../src/renderer/src/workbench/project-sessions";
import {
  keyOf,
  moveTab,
  openTab,
  saveTabs,
  type Tab,
} from "../../../../../src/renderer/src/workbench/tabs";

it("replaces only the submitted draft and persists no draft or model state", () => {
  const projectId = randomUUID();
  const a: Tab = {
    kind: "local",
    projectId,
    agentId: "codex",
    draftId: "first",
  };
  const b: Tab = { ...a, draftId: "second" };
  const sent: Tab = { ...a, conversationId: randomUUID() };
  const tabs = openTab([a, b], sent, keyOf(a));
  expect(openTab(tabs, sent)).toEqual([sent, b]);
  expect(
    saveTabs([...tabs, { kind: "cloud", draftId: "cloud-draft" }]),
  ).toEqual([{ kind: "local", conversationId: sent.conversationId }]);
});

it("keeps every project draft distinct across repeated and different agent selections", () => {
  const projectId = randomUUID();
  const drafts = (["codex", "kimi", "codex"] as const).map((agentId) => ({
    kind: "local" as const,
    projectId,
    agentId,
    projectDraft: true,
    draftId: randomUUID(),
  }));
  const tabs = drafts.reduce<Tab[]>((all, tab) => openTab(all, tab), []);
  const list = sessionList(tabs, keyOf(drafts[2]), []);
  expect(list.sessions.map((row) => row.id)).toEqual(drafts.map(keyOf));
  expect(list.sessions.map((row) => row.title)).toEqual([
    "codex · 新对话",
    "kimi · 新对话",
    "codex · 新对话 2",
  ]);
  const sent = { ...drafts[1], conversationId: randomUUID() };
  const next = openTab(tabs, sent, keyOf(drafts[1]));
  expect(sessionList(next, keyOf(sent), []).sessions.map((row) => row.id))
    .toEqual([keyOf(drafts[0]), keyOf(drafts[2])]);
});

it("lists independent shells and drafts without persisting handles or duplicating the first turn", () => {
  const projectId = randomUUID();
  const draft: Tab = {
    kind: "local",
    projectId,
    draftId: randomUUID(),
    agentId: "codex",
    projectDraft: true,
  };
  const first: Tab = {
    kind: "terminal",
    projectId,
    sessionId: randomUUID(),
    title: "终端 1",
    phase: "running",
    terminalId: randomUUID(),
  };
  const second: Tab = {
    ...first,
    sessionId: randomUUID(),
    title: "终端 2",
    terminalId: randomUUID(),
  };
  const tabs = openTab([draft, first], second);
  const list = sessionList(tabs, keyOf(second), []);
  expect(list.activeSession).toBe(keyOf(second));
  expect(list.sessions.map((row) => row.kind)).toEqual([
    "draft",
    "terminal",
    "terminal",
  ]);
  expect(JSON.stringify(list)).not.toContain(first.terminalId);
  expect(saveTabs(tabs)).toEqual([]);
  const sent: Tab = { ...draft, conversationId: randomUUID() };
  const updated = openTab(tabs, sent, keyOf(draft));
  expect(
    sessionList(updated, keyOf(sent), []).sessions.map((row) => row.title),
  ).toEqual(["终端 1", "终端 2"]);
  expect(saveTabs(updated)).toEqual([
    { kind: "local", conversationId: sent.conversationId },
  ]);
});

it("separates staged, unstaged, and identical names from other projects on reorder", () => {
  const path = "src/file.ts";
  const projectId = randomUUID();
  const index: Tab = {
    kind: "preview",
    projectId,
    target: { kind: "diff", stage: "staged", path },
  };
  const disk: Tab = {
    ...index,
    target: { kind: "diff", stage: "unstaged", path },
  };
  const other: Tab = { ...disk, projectId: randomUUID() };
  const before = [index, disk, other];
  expect(openTab(before, index)).toEqual(before);
  const moved = moveTab(before, keyOf(other), keyOf(index));
  expect(moved).toEqual([other, index, disk]);
  const layout = {
    side: "files",
    width: 360,
    height: 230,
    tabs: saveTabs(moved),
  };
  expect(workbenchLayoutSchema.parse(layout).tabs).toEqual(moved);
  expect(
    workbenchLayoutSchema.safeParse({
      ...layout,
      tabs: [{ ...disk, content: "no storage" }],
    }).success,
  ).toBe(false);
});
