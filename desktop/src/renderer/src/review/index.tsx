/// <reference types="vite/client" />
import { lazy, Suspense, useMemo, useState } from "react";
import type { EditorState } from "@codemirror/state";
import { FileText, GitCompareArrows, Pencil, RefreshCw } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { ToolToolbar } from "@best/workspace/tool-panel";
import { ManagementNotice } from "@best/workspace/management";
import type { CodeBuffer } from "@best/workspace/tools/editor";
import { Editor, type Editors } from "../editor";
import { FileTree } from "./file-tree";
import { clampPosition, columnOffset } from "./file-position";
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

const CodeEditor = lazy(() => import("@best/workspace/tools/editor"));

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
  const buffer = useMemo<CodeBuffer>(
    () => ({ source: { doc: content ?? "" } }),
    [content],
  );
  const reveal = useMemo(() => {
    const lineNumber = target.line;
    if (!lineNumber) return undefined;
    return (state: EditorState) => {
      const line = state.doc.line(clampPosition(lineNumber, state.doc.lines));
      return line.from + columnOffset(line.text, target.column);
    };
  }, [target.line, target.column]);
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
    <Suspense
      fallback={
        <p className={styles.note} role="status">
          正在加载代码预览…
        </p>
      }
    >
      <CodeEditor
        path={display(target.path)}
        buffer={buffer}
        reveal={reveal}
        showHeader={false}
      />
    </Suspense>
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
