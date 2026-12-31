import { useId, useLayoutEffect, useRef, useState } from "react";
import { conversationTitleSchema } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import { Dialog } from "@best/ui/dialog";
import { Check, X } from "lucide-react";
import styles from "./chat.module.css";

type ActionProps = {
  title: string;
  pending: boolean;
  error?: string;
  onCancel: () => void;
};

export function RenameConversation({
  title,
  onChange,
  pending,
  error,
  onCancel,
  onSave,
}: ActionProps & {
  onChange: (value: string) => void;
  onSave: (title: string) => void;
}) {
  const [invalid, setInvalid] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const feedback = useId();

  useLayoutEffect(() => {
    input.current?.select();
  }, []);

  useLayoutEffect(() => {
    if (error && document.activeElement === document.body)
      input.current?.focus();
  }, [error]);

  function save() {
    if (pending || composing.current) return;
    const result = conversationTitleSchema.safeParse(title);
    if (!result.success) {
      setInvalid(true);
      input.current?.focus();
      return;
    }
    onSave(result.data);
  }

  const message = invalid
    ? title.trim()
      ? "标题不能超过 100 个字符"
      : "请输入对话标题"
    : error;

  return (
    <>
      <InputGroup className={styles.rename}>
        <InputGroupInput
          ref={input}
          value={title}
          readOnly={pending}
          aria-label="对话标题"
          aria-invalid={invalid}
          aria-describedby={message ? feedback : undefined}
          autoComplete="off"
          enterKeyHint="done"
          onChange={(event) => {
            setInvalid(false);
            onChange(event.target.value);
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
          }}
          onKeyDown={(event) => {
            if (
              event.nativeEvent.isComposing ||
              event.keyCode === 229 ||
              composing.current
            )
              return;
            if (event.key !== "Escape" && event.key !== "Enter") return;
            event.preventDefault();
            if (pending || event.repeat) return;
            if (event.key === "Escape") onCancel();
            else save();
          }}
        />
        <IconButton
          type="button"
          loading={pending}
          onClick={save}
          title="保存"
          aria-label={pending ? "保存中" : "保存"}
        >
          <Check aria-hidden />
        </IconButton>
        <IconButton
          type="button"
          disabled={pending}
          onClick={onCancel}
          title="取消"
          aria-label="取消重命名"
        >
          <X aria-hidden />
        </IconButton>
      </InputGroup>
      {message && (
        <p id={feedback} className={styles.historyError} role="alert">
          {message}
        </p>
      )}
    </>
  );
}

export function DeleteConversationDialog({
  title,
  pending,
  error,
  generating,
  onCancel,
  onDelete,
}: ActionProps & { generating: boolean; onDelete: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!pending && error) cancel.current?.focus();
  }, [pending, error]);

  return (
    <Dialog
      title="删除对话？"
      size="sm"
      busy={pending}
      showClose={false}
      initialFocus={cancel}
      onClose={onCancel}
      className={styles.confirm}
      description={
        <>
          <strong>「{title}」</strong>
          <br />
          {generating
            ? "正在生成回复，请先停止生成再删除。"
            : "删除后将无法再查看此对话及其中的所有消息。此操作无法撤销。"}
        </>
      }
      footer={
        <>
          <Button ref={cancel} type="button" variant="outline" disabled={pending} onClick={onCancel}>
            取消
          </Button>
          <Button type="button" variant="destructive" loading={pending} disabled={generating}
            onClick={onDelete}>
            确认删除
          </Button>
        </>
      }
    >
      {error && (
        <p role="alert" className={styles.historyError}>
          {error}
        </p>
      )}
    </Dialog>
  );
}
