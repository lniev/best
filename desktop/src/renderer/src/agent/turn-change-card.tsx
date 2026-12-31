import { useMemo } from "react";
import type { LocalTask } from "@best/desktop-sdk";
import { TurnChangeSummary } from "@best/workspace/tools/turn-change-summary";
import { parseDiff } from "../review/diff";
import { display, type Open } from "../review/review";
import { changeTarget, previewChange, turnFiles } from "../review/turn-changes";

type Props = {
  task: LocalTask;
  disabled: boolean;
  authorized: boolean;
  busy: boolean;
  onPreview: Open;
  onUndo(): void;
};

const visualization = /(?:^|\/)out\/visualizations\/[^/]+\.html$/i;

// Parse each net patch once, even when its row starts collapsed. Never retain
// the parsed hunks in the chat or treat a legacy write as a whole-file delta.
function summarize(changes: LocalTask["changes"]) {
  return turnFiles(changes).map(edits => {
    const first = edits[0];
    const counts = edits.length === 1 && first.diff ? parseDiff(first.diff) : null;
    const undone = edits.every(edit => edit.undone);
    return {
      id: first.id,
      path: display(first.path),
      edits: edits.length,
      undone,
      partial: !undone && edits.some(edit => edit.undone),
      additions: counts?.additions,
      deletions: counts?.deletions,
      preview: previewChange(edits),
    };
  });
}

export function TurnChangeCard({ task, disabled, authorized, busy, onPreview, onUndo }: Props) {
  // The main process resolves late-reported patches immediately before settling.
  const finished = !["queued", "scheduled", "running", "waiting"].includes(task.status);
  const files = useMemo(() => finished ? summarize(task.changes) : [], [finished, task.changes]);
  if (!finished) return null;

  const remaining = task.changes.filter(change => !change.undone);
  const canUndo = authorized && !task.relocated && task.permission !== "read-only" &&
    !task.changeNotice && remaining.length > 0 &&
    remaining.every(change => change.canUndo && !visualization.test(change.path));

  return (
    <TurnChangeSummary
      key={task.id}
      id={task.id}
      files={files.map(({ preview, ...file }) => ({
        ...file,
        onPreview: preview ? () => onPreview(changeTarget(task, preview)) : undefined,
      }))}
      disabled={disabled}
      busy={busy}
      notice={task.changeNotice && display(task.changeNotice)}
      onUndo={canUndo ? onUndo : undefined}
    />
  );
}
