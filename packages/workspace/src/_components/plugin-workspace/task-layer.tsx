import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { usePluginNavigation } from "../../_hooks/use-workspace-plugin-navigation";
import { PluginTaskPanel, PluginTaskApproval } from "../plugin-tasks";
import styles from "../workspace.module.css";

type Apps = ReturnType<typeof usePluginNavigation>;

function TaskViewport({
  tasks,
  obscured,
}: {
  tasks: Apps["tasks"];
  obscured: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const { page, panel } = tasks;
  useLayoutEffect(() => {
    if (viewport.current && page?.status === "loading")
      void panel?.mount(viewport.current);
  }, [panel, page?.intent, page?.status]);
  return (
    <div
      ref={viewport}
      className={styles.taskViewport}
      data-plugin-container=""
      data-plugin-task-viewport="panel"
      data-obscured={obscured}
      inert={obscured}
      style={{ visibility: obscured ? "hidden" : "visible" }}
    />
  );
}

export function WorkspaceTaskLayer({
  apps,
  mobile,
  renderCaption,
}: {
  renderCaption?: (content: ReactNode) => ReactNode;
  apps: Apps;
  mobile: boolean;
}) {
  const { tasks, approval } = apps;
  const {
    visible,
    actions,
    rows,
    names,
    page,
    taskId,
    close,
    reopen,
    showList,
  } = tasks;
  const obscured = apps.overlay || !!apps.leave || apps.checking || !!approval;
  return (
    <>
      {visible && actions && (
        <div className={styles.taskLayer}>
          <PluginTaskPanel
            renderCaption={renderCaption}
            mobile={mobile}
            rows={rows}
            names={names}
            taskId={taskId}
            actions={actions}
            title={page?.item.name}
            status={page?.status}
            close={close}
            reopen={reopen}
            showList={() => showList()}
            viewport={
              page ? (
                <TaskViewport tasks={tasks} obscured={obscured} />
              ) : undefined
            }
          />
        </div>
      )}
      {approval && (
        <div
          key={approval.key}
          className={styles.taskApproval}
          data-plugin-approval={approval.key}
        >
          <PluginTaskApproval
            prompt={approval.prompt}
            name={approval.name}
            respond={approval.respond}
          />
        </div>
      )}
    </>
  );
}
