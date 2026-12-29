import { Button } from "@best/ui/button";
import { ArrowLeft, ListChecks, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useExtensionSlots } from "../../session";
import type { WorkspaceTaskPanelProps } from "../../_lib/plugin-host";
import { viewMessage } from "./task-display";
import { TaskRow } from "./task-row";
import styles from "./tasks.module.css";

export function PluginTaskPanel({
  rows,
  actions,
  names,
  taskId,
  title,
  status,
  viewport,
  mobile,
  close,
  showList,
  reopen,
  renderCaption,
}: WorkspaceTaskPanelProps & {
  renderCaption?: (content: ReactNode) => ReactNode;
}) {
  const local = useExtensionSlots()?.tasks;
  const [showLocal, setShowLocal] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const detail =
    taskId !== undefined || viewport != null || title !== undefined;
  const current = rows.find((row) => row.taskId === taskId);
  const label =
    title ??
    (current && names.get(current.installationId)) ??
    (detail ? "任务详情" : "插件任务");
  const message = status && viewMessage[status];
  if (showLocal && detail) setShowLocal(false);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [detail, taskId]);
  const header = (
    <header
      className={styles.bar}
      data-caption={renderCaption ? "" : undefined}
    >
      {detail && (
        <Button variant="ghost" onClick={showList} aria-label="返回任务列表">
          <ArrowLeft />
          列表
        </Button>
      )}
      <h2 ref={heading} tabIndex={-1}>
        <bdi>{label}</bdi>
      </h2>
      <Button
        size="icon"
        variant="ghost"
        aria-label="关闭任务面板"
        onClick={close}
      >
        <X />
      </Button>
    </header>
  );
  return (
    <section
      className={styles.panel}
      data-mobile={mobile}
      aria-label="任务面板"
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {renderCaption ? renderCaption(header) : header}
      {!detail && local && (
        <div className={styles.buttons} role="group" aria-label="任务来源">
          <Button
            variant="ghost"
            aria-pressed={!showLocal}
            onClick={() => setShowLocal(false)}
          >
            插件
          </Button>
          <Button
            variant="ghost"
            aria-pressed={showLocal}
            onClick={() => setShowLocal(true)}
          >
            本机
          </Button>
        </div>
      )}
      {!detail && local && showLocal ? (
        local
      ) : detail ? (
        <>
          <div className={styles.detail}>
            {message && <p role="status">{message}</p>}
            {taskId && !current && (
              <p role="status">任务不可用或权限已变化，请返回列表查看。</p>
            )}
            {current && (
              <TaskRow
                key={JSON.stringify([current.installationId, current.taskId])}
                row={current}
                actions={actions}
                name={label}
                detail
                reopen={reopen}
              />
            )}
          </div>
          {viewport}
        </>
      ) : rows.length ? (
        <div className={styles.list}>
          <p>
            关闭面板后，已受理的任务会继续。结果仅在本设备本次登录期间可用。
          </p>
          {rows.map((row) => (
            <TaskRow
              key={JSON.stringify([row.installationId, row.taskId])}
              row={row}
              name={names.get(row.installationId) ?? "应用任务"}
              actions={actions}
              detail={false}
              reopen={reopen}
            />
          ))}
        </div>
      ) : (
        <div className={styles.empty} role="status">
          <ListChecks size={30} aria-hidden />
          <h3>暂无可查看的任务</h3>
          <p>从应用发起任务后，可在这里查看进度和结果。</p>
        </div>
      )}
    </section>
  );
}
