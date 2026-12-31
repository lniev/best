import { expect, it, vi } from "vitest";
import type {
  LocalTask,
  LocalSnapshot,
  LocalStreamBatch,
} from "@best/desktop-sdk";
import { createSidebarSource } from "../../../../../src/renderer/src/agent/sidebar-source";
import { applyStreamBatch } from "../../../../../src/renderer/src/agent/stream-updates";

const task: LocalTask = {
  id: "00000000-0000-4000-8000-000000000001",
  conversationId: "c",
  projectId: "p",
  agentId: "codex",
  modelId: "default",
  prompt: "Check",
  status: "running",
  createdAt: 1,
  events: [],
  changes: [],
};
const initial: LocalSnapshot = {
  userId: 1,
  revision: 1,
  projects: [],
  agents: [],
  tasks: [task],
};

it("refreshes on every project metadata change and a conversation moving without its text changing", () => {
  const source = createSidebarSource();
  const project = {
    id: "p", name: "Folder", authorized: true, favorite: false, lastOpenedAt: 1, kind: "folder" as const,
  };
  source.update({ ...initial, projects: [project] });
  const reader = source.select("check");
  reader.get();
  const notify = vi.fn();
  reader.subscribe(notify);
  let row: LocalSnapshot["projects"][number] = project;
  for (const change of [
    { workspaceId: "group" }, { workspaceName: "Atlas" }, { position: 1 }, { folderPosition: 2 },
    { projectless: true as const },
  ]) {
    row = { ...row, ...change };
    source.update({ ...initial, projects: [row] });
    expect(reader.get()?.snapshot.projects[0]).toEqual(row);
  }
  source.update({ ...initial, projects: [row], tasks: [{ ...task, projectId: "other" }] });
  expect(notify).toHaveBeenCalledTimes(6);
  expect(reader.get()?.snapshot.tasks[0].projectId).toBe("other");
  expect(reader.get()?.hits).toEqual(new Set(["c"]));
});
function answer(snapshot: LocalSnapshot, from: number, text: string) {
  const batch: LocalStreamBatch = {
    userId: 1,
    baseRevision: snapshot.revision,
    revision: snapshot.revision + 1,
    changes: [
      { taskId: task.id, from, event: { kind: "answer", seq: 1, text } },
    ],
  };
  const next = applyStreamBatch(snapshot, batch);
  if (!next) throw new Error("invalid test stream");
  return [next, batch] as const;
}
it("does not wake the list on text and wakes a search only on its first matching batch", () => {
  const source = createSidebarSource();
  source.update(initial);
  const base = source.select(""),
    query = source.select(" Decimal ");
  const prev = base.get();
  expect(query.get()?.hits?.size).toBe(0);
  const redraw = vi.fn(),
    changed = vi.fn();
  base.subscribe(redraw);
  const stop = query.subscribe(changed);
  const first = answer(initial, 0, "Dec");
  source.update(...first);
  expect(changed).not.toHaveBeenCalled();
  const second = answer(first[0], 3, "imal");
  source.update(...second);
  source.update(...answer(second[0], 7, " 完成"));
  expect(changed).toHaveBeenCalledTimes(1);
  expect(query.get()?.hits).toEqual(new Set(["c"]));
  expect(source.select("完成").get()?.hits).toEqual(new Set(["c"]));
  source.update(structuredClone(second[0]));
  expect(base.get()).toBe(prev);
  expect(redraw).not.toHaveBeenCalled();
  stop();
  source.update({
    ...initial,
    revision: 5,
    tasks: [{ ...task, status: "completed" }],
  });
  expect(changed).toHaveBeenCalledTimes(1);
  expect(redraw).toHaveBeenCalledTimes(1);
  expect(query.get()?.hits?.size).toBe(0);
});
it("compares cloned metadata and invalidates replaced or removed answers, choices and users", () => {
  const source = createSidebarSource();
  const snapshot: LocalSnapshot = {
    ...initial,
    tasks: [
      {
        ...task,
        events: [
          { kind: "answer", seq: 1, text: "Secret" },
          { kind: "output", seq: 2, text: "ignored" },
        ],
      },
    ],
  };
  source.update(snapshot);
  const base = source.select(""),
    query = source.select("secret");
  const original = base.get();
  expect(query.get()?.hits?.has("c")).toBe(true);
  expect(source.select("ignored").get()?.hits?.size).toBe(0);
  source.update(structuredClone(snapshot));
  expect(base.get()).toBe(original);
  source.update({
    ...snapshot,
    revision: 2,
    tasks: [{ ...task, events: [{ kind: "answer", seq: 1, text: "public" }] }],
  });
  expect(query.get()?.hits?.size).toBe(0);
  expect(base.get()).toBe(original);
  source.update({
    ...initial,
    agentChoices: [{ conversationId: "c", agentId: "kimi" }],
  });
  expect(base.get()?.snapshot.agentChoices?.[0].agentId).toBe("kimi");
  source.update({ ...initial, userId: 2, tasks: [] });
  expect(query.get()?.hits?.size).toBe(0);
  const notify = vi.fn();
  base.get();
  base.subscribe(notify);
  source.clear();
  expect(notify).toHaveBeenCalledTimes(1);
  expect(base.get()).toBeUndefined();
});
it("updates the empty-branch prefix once, even if the first event arrives incrementally", () => {
  const source = createSidebarSource();
  const snap: LocalSnapshot = {
    ...initial,
    branches: [
      {
        id: "c",
        kind: "side",
        parentConversationId: "parent",
        throughTaskId: "t",
        ancestorTaskIds: [],
        title: "child",
        createdAt: 1,
        agentId: "codex",
        projectId: "p",
      },
    ],
  };
  source.update(snap);
  const rows = source.select("");
  const notify = vi.fn();
  rows.get();
  rows.subscribe(notify);
  const first = answer(snap, 0, "A");
  source.update(...first);
  source.update(...answer(first[0], 1, "B"));
  expect(notify).toHaveBeenCalledTimes(1);
  expect(rows.get()?.snapshot.tasks[0].events).toHaveLength(1);
});

it("finds supplements, artifact names and edits without searching tool output or disk paths", () => {
  const source = createSidebarSource();
  const row: LocalTask = {
    ...task,
    status: "completed",
    events: [
      { seq: 1, kind: "answer", text: "前文" },
      { seq: 2, kind: "steer", text: "保留窄窗口" },
      { seq: 3, kind: "output", text: "raw-command-output" },
      { seq: 4, kind: "answer", text: '\uE200visualize\uE202{"path":"/Users/private-local/chart.html"}\uE201' },
    ],
    changes: [{ id: crypto.randomUUID(), path: "src/aside.tsx", diff: "private-patch", undone: false }],
  };
  source.update({ ...initial, tasks: [row] });
  for (const value of ["保留窄窗口", "Chart.HTML", "aside.tsx"])
    expect(source.select(value).get()?.hits?.has("c")).toBe(true);
  for (const value of ["raw-command-output", "private-patch", "private-local", "visualize"])
    expect(source.select(value).get()?.hits?.size).toBe(0);
});
