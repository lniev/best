import type { LocalTask } from "@best/desktop-sdk";
import type { ReviewTarget } from "./review";

export type Change = LocalTask["changes"][number];
export type TurnTarget = Extract<ReviewTarget, { kind: "change" }>;

// Orca 1.4.214 shared/list-overflow.ts and NativeChatTurnDiffRollup.tsx.
// MIT, desktop/third-party/orca-LICENSE.txt. Don't hide a single extra row.
function shownRowCount(total: number, limit: number, minHidden = 2): number {
  const count = Math.max(0, total);
  const cap = Math.max(0, limit);
  return count - cap < Math.max(1, minHidden) ? count : cap;
}

export function changeTarget(task: LocalTask, change: Change): TurnTarget {
  return {
    kind: "change",
    taskId: task.id,
    changeId: change.id,
    path: change.path,
  };
}

// Some completed edits carry only a path. Keep them in the file count,
// without offering a button that would open an empty patch.
export function previewChange(edits: Change[]) {
  return edits.findLast((change) => !!change.diff.trim() || change.canUndo);
}

// A saved tab is only a reference. Resolve every part of it in the current
// project's snapshot before displaying a patch or offering an undo.
export function findChangeTask(
  tasks: LocalTask[],
  projectId: string,
  target: TurnTarget,
) {
  return tasks.find(
    (task) =>
      task.projectId === projectId &&
      task.id === target.taskId &&
      task.changes.some(
        (change) =>
          change.id === target.changeId && change.path === target.path,
      ),
  );
}

// Adapted from Orca 1.4.214 shared/native-chat/tools/native-chat-turn-diffs.ts.
// Older Best journals have a list of writes, not a net patch. Keep each write
// accessible, without summing overlapping hunks or treating the last as the net.
export function turnFiles(task: LocalTask, expanded: boolean) {
  const byPath = new Map<string, Change[]>();
  for (const change of task.changes) {
    const edits = byPath.get(change.path);
    if (edits) edits.push(change);
    else byPath.set(change.path, [change]);
  }
  const files = Array.from(byPath.values());
  const visible = expanded ? files.length : shownRowCount(files.length, 5);
  const remaining = task.changes.filter((c) => !c.undone);
  const finished = !["queued", "scheduled", "running", "waiting"].includes(
    task.status,
  );
  return {
    total: files.length,
    rows: files.slice(0, visible),
    hidden: files.length - visible,
    preview: files.map(previewChange).find(Boolean),
    finished,
    undone: remaining.length === 0,
    partial: remaining.length > 0 && remaining.length < task.changes.length,
    reversible:
      finished &&
      !task.changeNotice &&
      remaining.length > 0 &&
      remaining.every((c) => c.canUndo),
  };
}
