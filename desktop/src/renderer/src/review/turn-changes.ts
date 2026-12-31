import type { LocalTask } from "@best/desktop-sdk";
import type { ReviewTarget } from "./review";

export type Change = LocalTask["changes"][number];
export type TurnTarget = Extract<ReviewTarget, { kind: "change" }>;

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
export function turnFiles(changes: readonly Change[]) {
  const byPath = new Map<string, Change[]>();
  for (const change of changes) {
    const edits = byPath.get(change.path);
    if (edits) edits.push(change);
    else byPath.set(change.path, [change]);
  }
  return Array.from(byPath.values());
}
