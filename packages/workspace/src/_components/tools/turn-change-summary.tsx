"use client";

import { useId, useRef, useState } from "react";
import { ChevronDown, LockKeyhole, Pencil, Undo2 } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { DiffLineCounts } from "./review";
import styles from "./turn-change-summary.module.css";

// Hosts resolve permissions, previews and net patches. Each entry represents
// one distinct file, including the ones initially hidden by the disclosure.
export type TurnChangeFile = {
  id?: string;
  path: string;
  additions?: number;
  deletions?: number;
  edits?: number;
  undone?: boolean;
  partial?: boolean;
  onPreview?(): void;
};

type Props = {
  id?: string;
  files: readonly TurnChangeFile[];
  notice?: string;
  disabled?: boolean;
  busy?: boolean;
  onUndo?(): void;
};

const visibleLimit = 3;

function totalLines(files: readonly TurnChangeFile[]) {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    if (file.partial || file.undone || (file.edits ?? 1) > 1 ||
        file.additions === undefined || file.deletions === undefined) return;
    additions += file.additions;
    deletions += file.deletions;
  }
  return { additions, deletions };
}

function missingCounts(file: TurnChangeFile) {
  if (file.edits && file.edits > 1) return file.edits + " 次编辑";
  return file.onPreview ? "无行数统计" : "未记录文件差异";
}

function basename(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

function FileRow({ file, disabled, duplicate, namesOnly }: {
  file: TurnChangeFile;
  disabled?: boolean;
  duplicate: boolean;
  namesOnly: boolean;
}) {
  const statsId = useId();
  const slash = file.path.lastIndexOf("/");
  const directory = slash > 0 ? file.path.slice(0, slash) : "";
  const status = file.undone ? "已撤销" : file.partial ? "已部分撤销" : undefined;
  const details = (
    <>
      <span className={styles.location} data-duplicate={duplicate || undefined}>
        <bdi className={styles.name}>{basename(file.path)}</bdi>
        {directory && <span className={styles.path}><bdi dir="ltr">{directory}</bdi></span>}
      </span>
      {!namesOnly && <span className={styles.stats} id={statsId}>
        {status ?? (file.additions !== undefined && file.deletions !== undefined
          ? <DiffLineCounts additions={file.additions} deletions={file.deletions} />
          : missingCounts(file))}
      </span>}
    </>
  );
  return file.onPreview ? (
    <Button type="button" variant="ghost" className={styles.file}
      aria-label={"预览文件变更 " + file.path} aria-describedby={statsId}
      title={file.path} disabled={disabled} onClick={file.onPreview}>
      {details}
    </Button>
  ) : <div className={styles.file} title={file.path}>{details}</div>;
}

export function TurnChangeSummary({ files, id, notice, disabled, busy, onUndo }: Props) {
  const [expanded, setExpanded] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);
  const warning = notice && <p className={styles.notice} role="status">{notice}</p>;
  if (!files.length) return warning || null;

  const single = files.length === 1 ? files[0] : undefined;
  const visible = expanded ? files : files.slice(0, visibleLimit);
  const names = new Map<string, number>();
  for (const file of visible) {
    const name = basename(file.path);
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  const undone = files.every(file => file.undone);
  const partial = !undone && files.some(file => file.undone || file.partial);
  const preview = files.find(file => file.onPreview)?.onPreview;
  const namesOnly = !preview && files.every(file =>
    !file.undone && !file.partial && (file.edits ?? 1) === 1 &&
    file.additions === undefined && file.deletions === undefined);
  const canUndo = !!onUndo && !notice && !undone;
  const readOnly = !canUndo && !!preview && !undone;
  const Icon = readOnly ? LockKeyhole : Pencil;
  const label = single
    ? basename(single.path)
    : files.length + (undone ? " 个文件已撤销" : " 个文件已修改");
  const title = <><Icon aria-hidden /><bdi className={styles.name}>{label}</bdi></>;
  const counts = !notice ? totalLines(files) : undefined;
  const note = undone ? (single ? "已撤销" : "历史差异")
    : partial ? "已部分撤销"
    : !preview ? "未记录文件差异"
    : single && !counts && !notice ? missingCounts(single)
    : undefined;
  const undoLabel = partial ? "撤销本轮剩余变更" : "撤销本轮变更";
  return (
    <section className={styles.card} aria-label="本轮变更" data-turn-changes={id}
      data-single={single ? true : undefined}>
      <header className={styles.header}>
        {preview ? (
          <Button ref={titleButton} type="button" variant="ghost" className={styles.title}
            aria-label={"查看变更 · " + (single?.path ?? label) + (readOnly ? " · 仅供查看" : "")}
            title={single?.path ?? (readOnly ? "查看变更 · 仅供查看" : "查看变更")}
            disabled={disabled} onClick={preview}>
            {title}
          </Button>
        ) : <span className={styles.title} title={single?.path}>{title}</span>}
        {canUndo && (
          <IconButton type="button" size="xs" aria-label={undoLabel}
            className={styles.undo} title={busy ? "请等待项目任务结束" : undoLabel}
            disabled={disabled || busy} onClick={() => {
              // The undo trigger disappears on success. Let a confirmation
              // dialog restore focus to the same card's persistent control.
              titleButton.current?.focus({ preventScroll: true });
              onUndo();
            }}>
            <Undo2 aria-hidden />
          </IconButton>
        )}
        {counts ? (
          <span className={styles.stats}>
            <DiffLineCounts {...counts} />
            {counts.additions + counts.deletions > 0 && (
              <span className={styles.bar} aria-hidden>
                <span style={{ flexGrow: counts.additions }} />
                <span style={{ flexGrow: counts.deletions }} />
              </span>
            )}
          </span>
        ) : note && <span className={styles.stats}>{note}</span>}
      </header>
      {warning}
      {!single && (
        <div className={styles.files}>
          {visible.map(file => (
            <FileRow key={file.id ?? file.path} file={file} disabled={disabled} namesOnly={namesOnly}
              duplicate={(names.get(basename(file.path)) ?? 0) > 1} />
          ))}
        </div>
      )}
      {files.length > visibleLimit && (
        <Button type="button" variant="ghost" className={styles.more} aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}>
          <ChevronDown aria-hidden />
          {expanded ? "收起文件列表" : "另有 " + (files.length - visibleLimit) + " 个文件"}
        </Button>
      )}
    </section>
  );
}
