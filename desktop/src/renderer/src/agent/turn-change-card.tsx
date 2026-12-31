/// <reference types="vite/client" />
import { Button } from "@best/ui/button";
import { useMemo, useState } from "react";
import { ChevronDown, FileDiff, Undo2 } from "lucide-react";
import type { LocalTask } from "@best/desktop-sdk";
import { DiffLineCounts, parseDiff } from "../review/diff";
import { display, type Open } from "../review/review";
import {
  changeTarget,
  previewChange,
  turnFiles,
  type Change,
} from "../review/turn-changes";
import styles from "./turn-change-card.module.css";

type Props = {
  task: LocalTask;
  disabled: boolean;
  authorized: boolean;
  busy: boolean;
  onPreview: Open;
  onUndo(): void;
};

const visualization = /(?:^|\/)out\/visualizations\/[^/]+\.html$/i;

function SingleFileTitle({
  edits,
  label,
  note,
}: {
  edits: Change[];
  label: string;
  note: string;
}) {
  const path = display(edits[0].path);
  const name = path.slice(path.lastIndexOf("/") + 1);
  const patch = edits.length === 1 ? edits[0].diff : "";
  const counts = useMemo(() => (patch ? parseDiff(patch) : null), [patch]);
  return (
    <div className={styles.title} title={path}>
      <strong>
        {label} <bdi>{name}</bdi>
      </strong>
      {counts ? (
        <DiffLineCounts
          additions={counts.additions}
          deletions={counts.deletions}
        />
      ) : (
        <small>{edits.length > 1 ? edits.length + " 次编辑" : note}</small>
      )}
    </div>
  );
}

function FileRow({
  edits,
  open,
  disabled,
}: {
  edits: Change[];
  open(change: Change): void;
  disabled: boolean;
}) {
  const last = edits[edits.length - 1];
  const path = display(last.path);
  const patch = edits.length === 1 ? last.diff : "";
  const counts = useMemo(() => (patch ? parseDiff(patch) : null), [patch]);
  const undone = edits.every((edit) => edit.undone);
  const preview = previewChange(edits);
  const name = visualization.test(path)
    ? path.slice(path.lastIndexOf("/") + 1)
    : path;
  const details = (
    <>
      <bdi>{name}</bdi>
      {undone && <small>已撤销</small>}
      {counts ? (
        <DiffLineCounts
          additions={counts.additions}
          deletions={counts.deletions}
        />
      ) : (
        <small>
          {edits.length > 1 ? edits.length + " 次编辑" : "无行数统计"}
        </small>
      )}
    </>
  );
  return preview ? (
    <Button variant="ghost" size="sm"
      type="button"
      className={styles.file}
      aria-label={"预览文件变更 " + path}
      title={path}
      disabled={disabled}
      onClick={() => open(preview)}
    >
      {details}
    </Button>
  ) : (
    <div className={styles.file} title={path}>
      {details}
    </div>
  );
}

export function TurnChangeCard({
  task,
  disabled,
  authorized,
  busy,
  onPreview,
  onUndo,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const {
    total,
    rows,
    hidden,
    preview,
    finished,
    undone,
    partial,
    reversible,
  } = turnFiles(task, expanded);
  // The main process resolves late-reported file patches in files.finish()
  // right before marking the turn completed. Only show the settled summary.
  if (!finished) return null;
  if (!total)
    return task.changeNotice ? (
      <p className={styles.notice} role="status">
        {display(task.changeNotice)}
      </p>
    ) : null;
  const single = total === 1;
  const canUndo =
    authorized &&
    reversible &&
    task.permission !== "read-only" &&
    !task.changes.some((change) => !change.undone && visualization.test(change.path));
  const label = undone ? "已撤销" : "已编辑";
  const note = undone
    ? "历史差异"
    : partial
      ? "已部分撤销"
      : !preview
        ? "未记录文件差异"
        : !canUndo
          ? "仅供查看"
          : "本轮变更";
  const open = (change: Change) => onPreview(changeTarget(task, change));
  return (
    <section
      className={styles.card}
      aria-label="本轮变更"
      data-turn-changes={task.id}
      data-single={single || undefined}
    >
      <header>
        <span className={styles.icon}>
          <FileDiff size={18} aria-hidden />
        </span>
        {single ? (
          <SingleFileTitle edits={rows[0]} label={label} note={note} />
        ) : (
          <div className={styles.title}>
            <strong>
              {label} {total} 个文件
            </strong>
            <small>{note}</small>
          </div>
        )}
        {canUndo && (
          <Button variant="ghost" size="xs"
            type="button"
            aria-label="撤销本轮变更"
            title={
              busy
                ? "请等待项目任务结束"
                : partial
                  ? "撤销本轮剩余变更"
                  : "撤销本轮变更"
            }
            className={styles.undo}
            disabled={disabled || busy}
            onClick={onUndo}
          >
            撤销
            <Undo2 size={14} aria-hidden />
          </Button>
        )}
        {preview && (
          <Button variant="outline" size="xs"
            type="button"
            aria-label="查看变更"
            disabled={disabled}
            onClick={() => open(preview)}
          >
            查看变更
          </Button>
        )}
      </header>
      {task.changeNotice && (
        <p className={styles.notice} role="status">
          {display(task.changeNotice)}
        </p>
      )}
      {!single && rows.map((edits) => (
        <FileRow
          key={edits[0].path}
          edits={edits}
          open={open}
          disabled={disabled}
        />
      ))}
      {(hidden > 0 || expanded) && (
        <Button variant="ghost" size="xs"
          type="button"
          className={styles.more}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ChevronDown size={14} aria-hidden />
          {expanded ? "收起文件列表" : "再显示 " + hidden + " 个文件"}
        </Button>
      )}
    </section>
  );
}
