import { Button, IconButton } from "@best/ui/button";
import { ArrowLeft, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useExtensionSlots } from "../../session";
import type { WorkspaceTaskPanelProps } from "../../_lib/plugin-host";
import { FeedbackState } from "../feedback";
import { ToolTabs, ToolTabButton } from "../tool-panel";
import { viewMessage } from "./task-display";
import { TaskRow } from "./task-row";
import styles from "./tasks.module.css";

type PanelProps = WorkspaceTaskPanelProps & {
  renderCaption?: (content: ReactNode) => ReactNode;
};

export function PluginTaskPanel(props: PanelProps) {
  const local = useExtensionSlots()?.tasks;
  return <PluginTaskView {...props} local={local} />;
}

// Keep the host's local slot out of previews, including on desktop. The slot
// must remain a direct child of the section for the isolated preload.
export function PluginTaskView({
  rows, actions, names, taskId, title, status, viewport, mobile, close,
  showList, reopen, renderCaption, local, example = false,
}: PanelProps & { local?: ReactNode; example?: boolean }) {
  const [showLocal, setShowLocal] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = taskId !== undefined || viewport != null || title !== undefined;
  const current = rows.find((row) => row.taskId === taskId);
  const label = title ?? (current && names.get(current.installationId)) ?? (detail ? "任务详情" : "插件任务");
  const message = status && viewMessage[status];
  if (showLocal && detail) setShowLocal(false);

  useLayoutEffect(() => {
    if (!example) heading.current?.focus({ preventScroll: true });
  }, [detail, taskId, example]);

  const header = (
    <header className={styles.bar} data-caption={renderCaption ? "" : undefined}>
      {detail && (
        <IconButton type="button" onClick={showList} aria-label="返回任务列表" title="返回任务列表">
          <ArrowLeft aria-hidden />
        </IconButton>
      )}
      <h2 ref={heading} tabIndex={-1} title={label}><bdi>{label}</bdi></h2>
      <IconButton type="button" aria-label="关闭任务面板" title="关闭任务面板" onClick={close}>
        <X aria-hidden />
      </IconButton>
    </header>
  );

  return (
    <section
      className={styles.panel}
      data-density={example ? undefined : mobile ? "comfortable" : "compact"}
      aria-label="任务面板"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {renderCaption ? renderCaption(header) : header}
      {!detail && local && (
        <ToolTabs label="任务来源" className={styles.tabs}>
          <ToolTabButton selected={!showLocal} onClick={() => setShowLocal(false)}>插件</ToolTabButton>
          <ToolTabButton selected={showLocal} onClick={() => setShowLocal(true)}>本机</ToolTabButton>
        </ToolTabs>
      )}
      {!detail && local && showLocal ? (
        local
      ) : detail ? (
        <>
          <div className={styles.detail}>
            {message && (
              <FeedbackState compact tone={status === "loading" ? "loading" : "error"} title={message} />
            )}
            {taskId && !current && !message && (
              <FeedbackState compact tone="warning" title="任务不可用或权限已变化"
                actions={<Button type="button" variant="outline" onClick={showList}>返回列表</Button>} />
            )}
            {current && (
              <TaskRow key={JSON.stringify([current.installationId, current.taskId])}
                row={current} actions={actions} name={label} detail reopen={reopen} />
            )}
          </div>
          {viewport}
        </>
      ) : rows.length ? (
        <div className={styles.list}>
          <p className={styles.hint}>
            {example ? "仅演示任务状态，操作不会调用插件。" : "关闭面板后，已受理的任务会继续。结果仅在本设备本次登录期间可用。"}
          </p>
          {rows.map((row) => (
            <TaskRow key={JSON.stringify([row.installationId, row.taskId])}
              row={row} name={names.get(row.installationId) ?? "应用任务"}
              actions={actions} detail={false} reopen={reopen} />
          ))}
        </div>
      ) : (
        <div className={styles.empty}>
          <FeedbackState tone="empty" title="暂无可查看的任务" description="从应用发起任务后，可在这里查看进度和结果。" />
        </div>
      )}
    </section>
  );
}
