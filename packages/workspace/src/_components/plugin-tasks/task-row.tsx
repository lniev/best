import { Button } from "@best/ui/button";
import {
  CircleCheck,
  CircleDashed,
  CirclePause,
  CircleX,
  Hourglass,
  Loader,
  OctagonAlert,
  Square,
  TriangleAlert,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { WorkspaceTaskPanelProps } from "../../_lib/plugin-host";
import {
  actionError,
  taskDisplay,
  type Actions,
  type Task,
} from "./task-display";
import { FeedbackState } from "../feedback";
import { TaskResults } from "./task-results";
import styles from "./tasks.module.css";

const icons = {
  queued: CircleDashed,
  running: Loader,
  waiting_user: Hourglass,
  cancelling: CirclePause,
  cancelled: CircleX,
  interrupted: TriangleAlert,
  succeeded: CircleCheck,
  failed: OctagonAlert,
};

type Props = Pick<WorkspaceTaskPanelProps, "actions" | "reopen"> & {
  row: Task;
  name: string;
  detail: boolean;
};
type Command = Parameters<Actions["command"]>[0];

function TaskActions({
  row,
  actions,
  onDeclined,
  focusStatus,
}: Pick<Props, "row" | "actions"> & {
  onDeclined(): void;
  focusStatus(): void;
}) {
  const { taskId, state, prompt } = row;
  const { readable, stoppable } = taskDisplay(row);
  const [expired, setExpired] = useState<string>();
  const [owner, setOwner] = useState(actions);
  const [pending, setPending] = useState<Command>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const request = useRef<AbortController>(null);
  const show = useRef<HTMLButtonElement>(null);
  const deciding = state === "waiting_user" && prompt;
  useLayoutEffect(() => {
    if (!deciding) return;
    const timer = setTimeout(
      () => setExpired(deciding.id),
      Math.max(0, deciding.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deciding]);
  if (owner !== actions) {
    setOwner(actions);
    setReading(false);
    setPending(undefined);
    setError("");
  }
  useLayoutEffect(() => {
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [actions]);

  async function send(command: Command) {
    if (request.current) {
      if (command.kind !== "stop" || pending?.kind !== "decide") return;
      request.current.abort();
    }
    if (
      command.kind === "decide" &&
      (!prompt || prompt.expiresAt <= Date.now())
    ) {
      setExpired(command.promptId);
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    focusStatus();
    setError("");
    setPending(command);
    setReading(false);
    try {
      await actions.command(command, controller.signal);
      // The host can retire the prompt before acknowledging the decision.
      // Only the owning row can use that receipt, and never to infer a state.
      if (command.kind === "decide" && !command.allow) onDeclined();
    } catch (reason) {
      if (controller.signal.aborted) return;
      request.current = null;
      setPending(undefined);
      setError(actionError(reason));
    }
  }

  const visible = readable && reading;
  function close() {
    setReading(false);
    show.current?.focus({ preventScroll: true });
  }
  return (
    <>
      {(stoppable || readable || deciding) && (
        <div className={styles.buttons}>
          {deciding &&
            (expired === deciding.id ? (
              <p role="status">确认已超时，正在等待任务更新。</p>
            ) : (
              [true, false].map((allow) => (
                <Button
                  type="button"
                  key={String(allow)}
                  loading={pending?.kind === "decide" && pending.allow === allow}
                  variant={allow ? "default" : "outline"}
                  disabled={!!pending}
                  onClick={() =>
                    void send({
                      kind: "decide",
                      taskId,
                      promptId: deciding.id,
                      allow,
                    })
                  }
                >
                  {allow ? "继续计算" : "拒绝"}
                </Button>
              ))
            ))}
          {stoppable && (
            <Button
              type="button"
              variant="outline"
              loading={pending?.kind === "stop"}
              onClick={() => void send({ kind: "stop", taskId })}
            >
              <Square size={14} fill="currentColor" aria-hidden />
              停止任务
            </Button>
          )}
          {readable && (
            <>
              <Button
                type="button"
                ref={show}
                variant="outline"
                disabled={!!pending}
                aria-expanded={visible}
                onClick={() => (visible ? close() : setReading(true))}
              >
                {visible ? "收起结果" : "查看结果"}
              </Button>
              <Button
                type="button"
                variant="ghost"
                loading={pending?.kind === "clear"}
                disabled={!!pending}
                onClick={() => void send({ kind: "clear", taskId })}
              >
                清除结果
              </Button>
            </>
          )}
        </div>
      )}
      {error && <FeedbackState tone="error" compact title={error} />}
      {pending && <FeedbackState tone="loading" compact title="正在等待操作确认和任务更新…" />}
      {visible && (
        <TaskResults actions={actions} taskId={taskId} close={close} />
      )}
    </>
  );
}

export function TaskRow({ row, name, actions, reopen, detail }: Props) {
  const { state, prompt } = row;
  const { label, note, progress } = taskDisplay(row);
  const Icon = icons[state];
  const status = useRef<HTMLDivElement>(null);
  const [declined, setDeclined] = useState<Actions>();
  const owner = useRef<Actions>(null);
  useLayoutEffect(() => {
    owner.current = actions;
    return () => {
      owner.current = null;
    };
  }, [actions]);
  if (declined && declined !== actions) setDeclined(undefined);
  const explanation =
    state === "failed" && declined === actions
      ? "你已拒绝继续计算，本次任务未完成。"
      : note;
  return (
    <article className={styles.row} data-task-state={state}>
      <div className={styles.bar}>
        <h3>
          {!detail && <bdi>{name}</bdi>}
          <span>
            {row.operation === "math.squares" ? "平方计算" : "应用任务"}
          </span>
        </h3>
        {!detail && row.canOpen && (
          <Button
            type="button"
            variant="outline"
            onClick={(event) => reopen(row.taskId, event.currentTarget)}
          >
            打开任务
          </Button>
        )}
      </div>
      <div
        className={styles.state}
        ref={status}
        tabIndex={-1}
        data-state={state}
        role="status"
      >
        <Icon size={16} aria-hidden />
        {label}
        {progress !== undefined && <span>{progress}%</span>}
      </div>
      {progress !== undefined && (
        <progress aria-label="任务进度" value={progress} max={100} />
      )}
      {explanation && <p className={styles.note}>{explanation}</p>}
      <TaskActions
        key={JSON.stringify([
          row.canRead,
          row.canCancel,
          row.result,
          row.canRead ? row.seq : undefined,
          state === "queued" ? "running" : state,
          prompt?.id,
        ])}
        row={row}
        actions={actions}
        focusStatus={() => status.current?.focus({ preventScroll: true })}
        onDeclined={() => {
          if (owner.current === actions) setDeclined(actions);
        }}
      />
    </article>
  );
}
