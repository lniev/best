import { partSearchText } from "@best/message-core";
import { taskMessages } from "../../../shared/task-parts";
import type {
  LocalSnapshot,
  LocalStreamBatch,
  LocalTask,
} from "@best/desktop-sdk";

// Narrow subscriptions, adapted from Orca's sidebar/worktree-list/listing/
// use-main-list-model.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Each logged-in agent client owns one index. Only the chat consumes deltas
// unconditionally. The sidebar gets new rows on structural changes, and a
// search subscription wakes only when the set of matching conversations changes.
type Entry = { task: LocalTask; texts: string[] };

export function searchTexts(task: LocalTask) {
  if (task.compact) return [];
  return taskMessages(task).flatMap((message) => {
    const texts = message.parts.filter((part) => part.type === "markdown");
    return [
      texts.map((part) => part.text).join(""),
      ...message.parts.filter((part) => part.type !== "markdown").map(partSearchText).filter(Boolean),
    ];
  });
}
type View = { snapshot: LocalSnapshot; hits?: ReadonlySet<string> };

function sameRows(
  a: LocalSnapshot,
  b: LocalSnapshot,
  branches: ReadonlySet<string>,
) {
  if (a.userId !== b.userId || a.tasks.length !== b.tasks.length) return false;
  for (let i = 0; i < a.tasks.length; i++) {
    const x = a.tasks[i],
      y = b.tasks[i];
    if (
      x !== y &&
      (x.id !== y.id ||
        x.status !== y.status ||
        x.projectId !== y.projectId ||
        x.conversationId !== y.conversationId ||
        x.agentId !== y.agentId ||
        x.prompt !== y.prompt ||
        x.createdAt !== y.createdAt ||
        (branches.has(x.conversationId) &&
          !x.events.length !== !y.events.length))
    )
      return false;
  }
  // Full IPC snapshots clone these arrays. Compare the lightweight metadata
  // only on full refreshes, never for text or usage updates.
  return (
    (
      ["projects", "branches", "agentChoices", "archivedConversations"] as const
    ).every(
      (key) =>
        a[key] === b[key] || JSON.stringify(a[key]) === JSON.stringify(b[key]),
    ) &&
    a.agents.length === b.agents.length &&
    a.agents.every((x, i) => {
      const y = b.agents[i];
      return (
        x.id === y.id &&
        x.name === y.name &&
        x.enabled === y.enabled &&
        x.available === y.available
      );
    })
  );
}

export function createSidebarSource() {
  let metadata: LocalSnapshot | undefined;
  let latest: LocalSnapshot | undefined;
  const listeners = new Set<(batch?: LocalStreamBatch) => void>();
  const entries = new Map<string, Entry>();
  const position = new Map<string, number>();
  const branchIds = new Set<string>();

  function matches(t: LocalTask, needle: string, foldCase: boolean) {
    const held = entries.get(t.id);
    if (held?.task === t) return held.texts.some((text) => text.includes(needle));
    const texts = searchTexts(t);
    if (!foldCase) return texts.some((text) => text.includes(needle));
    const normalized = texts.map((text) => text.toLocaleLowerCase());
    entries.set(t.id, { task: t, texts: normalized });
    return normalized.some((text) => text.includes(needle));
  }

  function select(query: string) {
    const needle = query.trim().toLocaleLowerCase();
    const foldCase = !/^[\p{Script=Han}\d\s._-]+$/u.test(needle);
    let view: View | undefined;
    let inspected: LocalSnapshot | undefined;
    const read = (batch?: LocalStreamBatch) => {
      if (!metadata || !latest) {
        inspected = undefined;
        view = undefined;
        return undefined;
      }
      if (view?.snapshot === metadata && (!needle || inspected === latest))
        return view;
      inspected = latest;
      if (!needle) return (view = { snapshot: metadata });
      // Validated stream batches only append answers; a previous match
      // cannot disappear until the next full snapshot.
      const prior = view?.hits;
      if (batch && prior && view?.snapshot === metadata) {
        // Avoid copying thousands of hits and scanning the same task for
        // every delta in a batch. Read the final, already merged answer.
        const touched = new Set<string>();
        let added: Set<string> | undefined;
        for (const change of batch.changes) {
          if (
            !("event" in change) ||
            !["answer", "steer"].includes(change.event.kind) ||
            touched.has(change.taskId)
          )
            continue;
          touched.add(change.taskId);
          const index = position.get(change.taskId);
          if (index === undefined) continue;
          const task = latest.tasks[index];
          if (
            !prior.has(task.conversationId) &&
            matches(task, needle, foldCase)
          ) {
            added ??= new Set(prior);
            added.add(task.conversationId);
          }
        }
        if (!added) return view;
        return (view = { snapshot: metadata, hits: added });
      }
      const hits = new Set<string>();
      for (const task of latest.tasks) {
        if (!hits.has(task.conversationId) && matches(task, needle, foldCase))
          hits.add(task.conversationId);
      }
      if (
        view?.snapshot === metadata &&
        prior &&
        prior.size === hits.size &&
        [...hits].every((id) => prior.has(id))
      )
        return view;
      return (view = { snapshot: metadata, hits });
    };
    return {
      get: () => read(),
      subscribe(notify: () => void) {
        const onChange = (batch?: LocalStreamBatch) => {
          if (batch && !needle) return;
          const before = view;
          if (read(batch) !== before) notify();
        };
        listeners.add(onChange);
        return () => {
          listeners.delete(onChange);
        };
      },
    };
  }

  function reset() {
    entries.clear();
    position.clear();
    branchIds.clear();
    metadata = latest = undefined;
  }
  function clear() {
    reset();
    for (const listener of listeners) listener();
  }
  function update(next: LocalSnapshot, batch?: LocalStreamBatch) {
    if (!latest || latest.userId !== next.userId) {
      reset();
      batch = undefined;
    }
    latest = next;
    if (
      batch &&
      branchIds.size &&
      batch.changes.some((c) => {
        const i = position.get(c.taskId);
        return (
          "event" in c &&
          c.event.seq === 1 &&
          c.from === 0 &&
          i !== undefined &&
          branchIds.has(next.tasks[i].conversationId)
        );
      })
    )
      batch = undefined;
    if (!batch) {
      if (!metadata || !sameRows(metadata, next, branchIds)) metadata = next;
      position.clear();
      next.tasks.forEach((t, i) => position.set(t.id, i));
      for (const id of entries.keys())
        if (!position.has(id)) entries.delete(id);
      branchIds.clear();
      for (const b of next.branches ?? []) branchIds.add(b.id);
    }
    for (const listener of listeners) listener(batch);
  }
  return { select, update, clear };
}
export type SidebarSource = ReturnType<typeof createSidebarSource>;
