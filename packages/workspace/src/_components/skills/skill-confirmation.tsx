import { useRef } from "react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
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
  const cancel = useRef<HTMLButtonElement>(null);
  return (
    <Dialog
      title={deleting ? "删除技能？" : "放弃未保存的更改？"}
      description={
        deleting
          ? `将从当前账号删除「${name}」，未保存的更改也会丢失。此操作无法撤销。`
          : "当前输入的内容将丢失。"
      }
      onClose={onCancel}
      size="sm"
      showClose={false}
      initialFocus={cancel}
      busy={busy}
      footer={
        <>
          <Button
            ref={cancel}
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {deleting ? "取消" : "继续编辑"}
          </Button>
          <Button variant="destructive" loading={busy} onClick={onConfirm}>
            {deleting ? "确认删除" : "放弃更改"}
          </Button>
        </>
      }
    >
      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}
    </Dialog>
  );
}
