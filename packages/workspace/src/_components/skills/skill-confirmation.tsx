import { useId, useLayoutEffect, useRef } from "react";
import styles from "./skills.module.css";

type ConfirmationProps = {
  deleting: boolean;
  busy: boolean;
  name?: string;
  error?: string;
  onCancel: () => void;
  onConfirm: () => void;
};

export function SkillConfirmation({
  deleting,
  busy,
  name,
  error,
  onCancel,
  onConfirm,
}: ConfirmationProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const description = useId();

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      className={styles.confirm}
      aria-labelledby={heading}
      aria-describedby={description}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id={heading}>{deleting ? "删除技能？" : "放弃未保存的更改？"}</h2>
      <p id={description}>
        {deleting
          ? `将从当前账号删除「${name}」，未保存的更改也会丢失。此操作无法撤销。`
          : "当前输入的内容将丢失。"}
      </p>
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
      <div>
        <button disabled={busy} onClick={onCancel}>
          {deleting ? "取消" : "继续编辑"}
        </button>
        <button
          disabled={busy}
          className={styles.destructive}
          onClick={onConfirm}
        >
          {deleting ? "确认删除" : "放弃更改"}
        </button>
      </div>
    </dialog>
  );
}
