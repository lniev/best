import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useComputerUse } from "./context";
import styles from "./approval.module.css";

export function ComputerApproval() {
  const { state } = useComputerUse();
  const approval = state?.approval;
  if (!approval) return null;
  const root = document.querySelector("#root > [data-light]") ?? document.body;
  return createPortal(<Dialog key={approval.id} />, root);
}

function Dialog() {
  const { state, pending, issue, run } = useComputerUse();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const denyRef = useRef<HTMLButtonElement>(null);
  const approval = state?.approval;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    denyRef.current?.focus();
    return () => dialog.close();
  }, []);

  if (!approval) return null;
  const taskId = state?.taskId;
  const choices = approval.choices;
  // 1 是永久授权（仅当 choices 提供“始终允许”时存在）；0 保留旧义（本轮允许）。
  const persistent = choices.length > 1 && choices[1] === "始终允许";
  const primaryIndex = persistent ? 1 : 0;
  const scope =
    state?.agentName === "Best Cloud" ? "Best Cloud" : "本机 Agent";
  const subtitle = [state?.agentName?.trim(), state?.action?.trim()]
    .filter(Boolean)
    .join(" · ");

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby="cua-approval-title"
      onCancel={(event) => {
        event.preventDefault();
        run({ op: "decide", id: approval.id, choice: null });
      }}
    >
      <div className={styles.body}>
        <h2 id="cua-approval-title" className={styles.title}>
          电脑操作授权
        </h2>
        {subtitle && (
          <p className={styles.subtitle} title={subtitle}>
            {subtitle}
          </p>
        )}
        <p className={styles.message}>{approval.message}</p>
        <p className={styles.note}>
          允许后，应用内容可能发送给当前模型；工具返回的截图会随对话保留。
        </p>
        {persistent && (
          <p className={styles.note}>
            {scope === "Best Cloud"
              ? ""
              : `选择「始终允许」后，${scope} 可在后续任务中使用此权限。可在设置中撤销。`}
          </p>
        )}
        {issue && (
          <p className={styles.issue} role="alert">
            {issue}
          </p>
        )}
        <div className={styles.foot}>
          <button
            ref={denyRef}
            type="button"
            className={styles.secondary}
            data-cua-id={approval.id}
            data-cua-choice="deny"
            onClick={() => run({ op: "decide", id: approval.id, choice: null })}
          >
            拒绝
          </button>
          {choices.map((label, index) => (
            <button
              key={index}
              type="button"
              className={index === primaryIndex ? styles.primary : styles.secondary}
              data-cua-id={approval.id}
              data-cua-choice={String(index)}
              disabled={pending}
              onClick={() =>
                run({ op: "decide", id: approval.id, choice: index })
              }
            >
              {label}
            </button>
          ))}
        </div>
        {taskId && (
          <div className={styles.bottom}>
            <button
              type="button"
              className={styles.takeover}
              title="停止当前任务并收回控制权"
              onClick={() => run({ op: "stop", taskId })}
            >
              停止并接管
            </button>
            <span className={styles.takeoverNote}>
              只停止本轮任务，不会撤销已记住的授权
            </span>
          </div>
        )}
      </div>
    </dialog>
  );
}
