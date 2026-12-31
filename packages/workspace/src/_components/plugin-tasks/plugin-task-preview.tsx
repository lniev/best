import { useEffect, useMemo, useState } from "react";
import { Button } from "@best/ui/button";
import { FeedbackState } from "../feedback";
import type { Actions, Task } from "./task-display";
import { PluginTaskView } from "./task-panel";
import styles from "./tasks.module.css";

const names = new Map([["squares", "批量计算"], ["example", "公式示例"]]);
function initialRows(): Task[] {
  return [
    {
      installationId: "squares", taskId: "confirmation", seq: 1,
      operation: "math.squares", state: "waiting_user", percent: 50,
      canOpen: false, canRead: false, canCancel: true,
      prompt: { id: "example", expiresAt: Date.now() + 30 * 60_000 },
    },
    {
      installationId: "example", taskId: "result", seq: 1,
      operation: "math.squares", state: "succeeded", percent: 100,
      canOpen: false, canRead: true, canCancel: false, result: "available",
    },
  ];
}

// No host binding, permissions, stored IDs or plugin code.
export function PluginTaskPreview() {
  const [rows, setRows] = useState(initialRows);
  const [closed, setClosed] = useState(false);
  const running = rows.some(row => row.state === "running");
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => {
      setRows(items => items.map(row => row.state === "running"
        ? { ...row, state: "succeeded", percent: 100, seq: row.seq + 1, result: "available", canCancel: false, canRead: true }
        : row));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [running]);

  const actions = useMemo<Actions>(() => ({
    async command(command, signal) {
      if (signal.aborted) return;
      setRows(items => items.map(row => {
        if (row.taskId !== command.taskId) return row;
        const next = { ...row, seq: row.seq + 1, prompt: undefined };
        if (command.kind === "clear" && row.canRead)
          return { ...next, result: "expired", canRead: false };
        if (command.kind === "stop" && row.canCancel)
          return { ...next, state: "cancelled", canCancel: false };
        if (command.kind === "decide" && command.promptId === row.prompt?.id)
          return command.allow
            ? { ...next, state: "running", percent: 75 }
            : { ...next, state: "failed", canCancel: false };
        return row;
      }));
    },
    async readResult({ cursor }) {
      const start = cursor ? 4 : 1;
      return {
        items: [start, start + 1, start + 2].map(index => ({ index, square: index ** 2 })),
        nextCursor: cursor ? undefined : "next",
      };
    },
  }), []);

  return (
    <div className={styles.example} data-plugin-task-preview="">
      {closed ? (
        <FeedbackState tone="info" title="示例面板已关闭" description="已受理的任务仍会继续。"
          actions={<Button type="button" variant="outline" onClick={() => setClosed(false)}>查看插件任务</Button>} />
      ) : (
        <PluginTaskView rows={rows} names={names} actions={actions} mobile={false} example
          close={() => setClosed(true)} reopen={() => setClosed(false)} showList={() => setClosed(false)} />
      )}
    </div>
  );
}
