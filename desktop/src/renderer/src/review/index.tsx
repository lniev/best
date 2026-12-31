/// <reference types="vite/client" />
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileText, GitCompareArrows, Pencil, RefreshCw } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ToolToolbar } from "@best/workspace/tool-panel";
import { ManagementNotice } from "@best/workspace/management";
import { Editor, type Editors } from "../editor";
import { FileTree } from "./file-tree";
import { filePosition, numberLines, pageSize } from "./file-position";
import { ChangePreview, Changes } from "./changes";
import { DiffMode } from "./diff";
import {
  display,
  stageLabels,
  useReview,
  type ReviewContext,
  type FileTarget,
  type ReviewTarget,
  type Open,
} from "./review";
import styles from "./review.module.css";

export type { ReviewTarget } from "./review";

type Mode = "files" | "changes";
const permission = "请先在会话中重新授权项目文件夹。";

export function ReviewPanel({
  mode,
  revision,
  onOpen,
  onRefresh,
  refreshDisabled,
  ...context
}: ReviewContext & {
  mode: Mode;
  onRefresh?(): void;
  refreshDisabled?: boolean;
  revision: number;
  onOpen: Open;
}) {
  const { project, active } = context;
  const files = mode === "files";
  return (
    <section
      className={styles.review}
      data-density="compact"
      role="tabpanel"
      aria-label={files ? "文件" : "变更"}
      key={project.id}
    >
      {!project.authorized && (
        <div className={styles.note}>
          <ManagementNotice tone="warning" role="status">
            {permission}
          </ManagementNotice>
        </div>
      )}
      {active &&
        (files ? (
          project.authorized && (
            <FileTree
              context={context}
              onRefresh={onRefresh}
              refreshDisabled={refreshDisabled}
              revision={revision}
              onOpen={onOpen}
            />
          )
        ) : (
          <Changes
            key={`${String(project.authorized)}:${context.summaryReview?.id ?? ""}`}
            context={context}
            revision={revision}
            onOpen={onOpen}
            onRefresh={onRefresh}
            refreshDisabled={refreshDisabled}
          />
        ))}
    </section>
  );
}

function FilePreview({
  context,
  target,
  revision,
}: {
  context: ReviewContext;
  target: FileTarget;
  revision: number;
}) {
  const { data, error } = useReview(
    context,
    { op: "file", projectId: context.project.id, path: target.path },
    revision,
  );
  const content = data?.content;
  const lines = useMemo(() => numberLines(content ?? ""), [content]);
  const position = useMemo(
    () => filePosition(content ?? "", lines, target),
    [content, lines, target],
  );
  const [manual, navigate] = useState<{ page: number; target: FileTarget }>();
  const page =
    manual?.target === target
      ? Math.min(manual.page, lines.offsets.length - 1)
      : (position?.page ?? 0);
  const hit = position?.page === page ? position : undefined;
  const region = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const container = region.current;
    if (!container || !cursor.current || !hit) return;
    const box = container.getBoundingClientRect();
    const point = cursor.current.getBoundingClientRect();
    // Scroll only this pane. scrollIntoView can also move the conversation.
    container.scrollTop +=
      point.top - box.top - (box.height - point.height) / 2;
    container.scrollLeft += point.left - box.left - box.width / 2;
  }, [hit]);
  const start = page * pageSize;
  const numbers = useMemo(
    () =>
      Array.from(
        { length: Math.min(pageSize, lines.count - start) },
        (_, i) => start + i + 1,
      ).join("\n"),
    [start, lines.count],
  );
  if (error)
    return (
      <p className={styles.note} role="alert">
        {error}
      </p>
    );
  if (content === undefined)
    return (
      <p className={styles.note} role="status">
        正在读取文件…
      </p>
    );
  if (!content.length) return <p className={styles.note}>此文件为空。</p>;
  return (
    <>
      <div
        key={page}
        className={styles.document}
        ref={region}
        tabIndex={0}
        role="region"
        aria-label="文件内容"
      >
        <pre className={styles.gutter} aria-hidden>
          {numbers}
        </pre>
        <pre>
          <code>
            {hit ? (
              <>
                {display(content.slice(lines.offsets[page], hit.from))}
                <mark className={styles.reveal} data-line={hit.line}>
                  {display(content.slice(hit.from, hit.anchor))}
                  <span
                    ref={cursor}
                    data-column={hit.column}
                    className={target.column ? styles.cursor : styles.anchor}
                  />
                  {display(content.slice(hit.anchor, hit.to))}
                </mark>
                {display(content.slice(hit.to, lines.offsets[page + 1]))}
              </>
            ) : (
              display(
                content.slice(lines.offsets[page], lines.offsets[page + 1]),
              )
            )}
          </code>
        </pre>
      </div>
      <footer className={styles.footer}>
        {hit && (
          <span>
            行 {hit.line}，列 {hit.column} ·{" "}
          </span>
        )}
        UTF-8 · {lines.count} 行 · 只读
        {lines.offsets.length > 1 && (
          <>
            <Button
              variant="outline"
              type="button"
              disabled={!page}
              onClick={() => navigate({ page: page - 1, target })}
            >
              上一页
            </Button>
            <span>
              {page + 1} / {lines.offsets.length}
            </span>
            <Button
              variant="outline"
              type="button"
              disabled={page >= lines.offsets.length - 1}
              onClick={() => navigate({ page: page + 1, target })}
            >
              下一页
            </Button>
          </>
        )}
      </footer>
    </>
  );
}

export function ReviewPreview({
  target,
  editors,
  onOpen,
  ...context
}: ReviewContext & { target: ReviewTarget; editors?: Editors; onOpen: Open }) {
  const [revision, refresh] = useState(0);
  const [split, setSplit] = useState(false);
  const canRead = context.project.authorized || target.kind === "change";
  const key = JSON.stringify([context.project.id, target, revision]);
  if (target.kind === "folder") {
    return (
      <section
        className={styles.preview}
        data-density="compact"
        aria-label="文件夹预览"
      >
        {canRead ? (
          <FileTree
            rootPath={target.path}
            context={context}
            revision={revision}
            onOpen={onOpen}
            onRefresh={() => refresh((value) => value + 1)}
          />
        ) : (
          <div className={styles.note}>
            <ManagementNotice tone="warning" role="status">
              {permission}
            </ManagementNotice>
          </div>
        )}
      </section>
    );
  }
  if (target.kind === "file" && editors && canRead && context.active) {
    const tab = editors.get(context.project.id, target.path);
    if (tab)
      return (
        <Editor
          editors={editors}
          tab={tab}
          reveal={target}
          fileVersion={context.fileVersion}
          quote={context.quote}
        />
      );
  }
  return (
    <section
      className={styles.preview}
      data-density="compact"
      aria-label="项目预览"
    >
      <ToolToolbar className={styles.previewHeader}>
        {target.kind === "file" ? (
          <FileText size={15} aria-hidden />
        ) : (
          <GitCompareArrows size={15} aria-hidden />
        )}
        <bdi title={display(target.path)}>{display(target.path)}</bdi>
        <span className={styles.mode}>
          {target.kind === "file"
            ? "只读"
            : target.kind === "diff"
              ? stageLabels[target.stage]
              : "本轮变更"}
        </span>
        {target.kind === "file" && editors && (
          <Button
            type="button"
            variant="ghost"
            disabled={!canRead || !context.active}
            aria-label="编辑"
            title="编辑文件"
            onClick={() => editors.open(context.project.id, target.path)}
          >
            <Pencil size={14} aria-hidden />
            <span className={styles.mode}>编辑</span>
          </Button>
        )}
        {(target.kind === "diff" || target.kind === "change") && (
          <DiffMode split={split} toggle={() => setSplit(!split)} />
        )}
        {target.kind !== "change" && (
          <IconButton
            type="button"
            disabled={!canRead || !context.active}
            aria-label="刷新预览"
            title="刷新预览"
            onClick={() => refresh((value) => value + 1)}
          >
            <RefreshCw aria-hidden />
          </IconButton>
        )}
      </ToolToolbar>
      {!canRead ? (
        <p className={styles.note}>{permission}</p>
      ) : (
        context.active &&
        (target.kind === "file" ? (
          <FilePreview
            key={key}
            context={context}
            target={target}
            revision={revision}
          />
        ) : (
          <div className={styles.list} key={key}>
            <ChangePreview
              context={context}
              target={target}
              split={split}
              revision={revision}
              showCounts
            />
          </div>
        ))
      )}
    </section>
  );
}
