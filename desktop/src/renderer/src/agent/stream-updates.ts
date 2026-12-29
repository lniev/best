import { appendTaskPart, projectTaskMessages } from "../../../shared/task-parts";
import { localStreamBatchSchema } from "@best/contracts";
import type {
  LocalSnapshot,
  LocalStreamBatch,
  LocalTask,
} from "@best/desktop-sdk";

// Text append validation (a continuation must begin exactly where the text
// this side holds ends, and must extend the same growing item) is modeled on
// Orca's agent-session live read: agent-session-text-append.ts (MIT), see
// desktop/third-party/orca-LICENSE.txt.

type Event = LocalTask["events"][number];

const MAX_TEXT = 65536;
const APPENDABLE: ReadonlySet<Event["kind"]> = new Set([
  "answer",
  "output",
  "summary",
]);

function sameActivity(a: Event["activity"], b: Event["activity"]) {
  return (
    a === b ||
    (!!a &&
      !!b &&
      a.id === b.id &&
      a.action === b.action &&
      a.state === b.state)
  );
}

// `held` is the last stored event, `update` the continuation frame.
function canAppend(held: Event, update: Event, from: number) {
  return (
    APPENDABLE.has(update.kind) &&
    held.seq === update.seq &&
    held.text.length === from &&
    held.kind === update.kind &&
    sameActivity(held.activity, update.activity) &&
    from + update.text.length <= MAX_TEXT
  );
}

/**
 * Validates and applies an incremental batch to a snapshot. The schema
 * parse yields copies, so the input is never mutated. Untouched tasks keep
 * their references, and each touched task's events array and object are
 * copied at most once per batch. Any mismatch returns undefined.
 */
export function applyStreamBatch(
  snapshot: LocalSnapshot,
  batch: LocalStreamBatch,
): LocalSnapshot | undefined {
  const parsed = localStreamBatchSchema.safeParse(batch);
  if (!parsed.success) return undefined;
  const { userId, baseRevision, revision, changes } = parsed.data;
  if (
    userId !== snapshot.userId ||
    baseRevision !== snapshot.revision ||
    revision < baseRevision ||
    revision - baseRevision !== changes.length
  )
    return undefined;

  const index = new Map<string, number>();
  snapshot.tasks.forEach((task, i) => index.set(task.id, i));
  // Tasks and their events arrays are detached lazily, once per batch, on the
  // first change that touches them; later changes append to the copies.
  const working = new Map<number, LocalTask>();
  const detached = new Set<number>();
  function detach(i: number, task: LocalTask) {
    const copy = { ...task, events: task.events.slice() };
    working.set(i, copy);
    detached.add(i);
    return copy;
  }

  for (const change of changes) {
    const i = index.get(change.taskId);
    if (i === undefined) return undefined;
    const task = working.get(i) ?? snapshot.tasks[i];
    if (!task) return undefined;
    if (task.status !== "running") return undefined;
    if ("liveOutputRate" in change) {
      working.set(i, { ...task, liveOutputRate: change.liveOutputRate });
      continue;
    }
    if ("usage" in change) {
      // The parsed usage is already a copy, so store it without cloning again.
      working.set(i, { ...task, usage: change.usage });
      continue;
    }
    const { from, event } = change;
    if (from === 0) {
      if (event.seq !== task.events.length + 1) return undefined;
      const target = detached.has(i) ? task : detach(i, task);
      target.events.push(event);
      continue;
    }
    const held = task.events[task.events.length - 1];
    if (
      !held ||
      event.seq !== task.events.length ||
      !canAppend(held, event, from)
    )
      return undefined;
    const target = detached.has(i) ? task : detach(i, task);
    target.events[target.events.length - 1] = {
      ...held,
      text: held.text + event.text,
    };
  }

  if (working.size === 0) return { ...snapshot, revision };
  const tasks = snapshot.tasks.slice();
  for (const [i, task] of working) {
    if (task.partsVersion === 1 && detached.has(i)) {
      // Coalesce an entire batch of token deltas into one tail replacement.
      // A new event may change role, grouping or ownership of a preview.
      const prior = snapshot.tasks[i].events.at(-1);
      const next = task.events.at(-1);
      task.partMessages = prior && next && prior.seq === next.seq
        ? appendTaskPart(task, {
            taskId: task.id,
            from: prior.text.length,
            event: { ...next, text: next.text.slice(prior.text.length) },
          })
        : projectTaskMessages(task);
    }
    tasks[i] = task;
  }
  return { ...snapshot, revision, tasks };
}
