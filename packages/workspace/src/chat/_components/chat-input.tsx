import {
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { ArrowUp, Clock3, Square } from "lucide-react";
import { IconButton } from "@best/ui/button";
import { InputGroup, InputGroupTextarea } from "@best/ui/input-group";
import styles from "./chat.module.css";

type DraftProps = Omit<ComponentProps<"textarea">, "onKeyDown"> & {
  onSend(): void;
  onShortcut?(event: KeyboardEvent<HTMLTextAreaElement>): boolean;
};

function fitDraft(node: HTMLTextAreaElement) {
  node.style.height = "auto";
  node.style.height = `${node.scrollHeight}px`;
}

// All transports share the same IME, completion and submission priority.
export function ChatTextArea({
  ref, onSend, onShortcut, onCompositionStart, onCompositionEnd, onBlur, ...props
}: DraftProps) {
  const field = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  useImperativeHandle(ref, () => field.current!, []);

  useLayoutEffect(() => {
    const node = field.current;
    if (node && !CSS.supports("field-sizing", "content")) fitDraft(node);
  }, [props.value, props.placeholder]);

  useLayoutEffect(() => {
    const node = field.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
    let width = node.clientWidth;
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width) return;
      width = node.clientWidth;
      fitDraft(node);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <InputGroupTextarea
      rows={1}
      autoComplete="off"
      enterKeyHint="enter"
      {...props}
      ref={field}
      onCompositionStart={event => {
        composing.current = true;
        onCompositionStart?.(event);
      }}
      onCompositionEnd={event => {
        composing.current = false;
        onCompositionEnd?.(event);
      }}
      onBlur={event => {
        composing.current = false;
        onBlur?.(event);
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || composing.current ||
            event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (onShortcut?.(event) || event.defaultPrevented) return;
        if (event.key !== "Enter" || event.shiftKey || event.currentTarget.readOnly) return;
        event.preventDefault();
        if (!event.repeat) onSend();
      }}
    />
  );
}

// Form submission, tool availability and approvals belong to each transport.
export function ChatInput({
  children,
  controls,
  sending,
  canSend,
  canStop,
  onStop,
  scheduled,
  submitLabel,
  disabled,
}: {
  children: ReactNode;
  controls: ReactNode;
  sending: boolean;
  canSend: boolean;
  canStop: boolean;
  onStop(): void;
  scheduled?: boolean;
  submitLabel?: string;
  disabled?: boolean;
}) {
  const stop = canStop && !canSend;
  const action = stop
    ? "停止生成"
    : sending
      ? "发送中"
      : scheduled
        ? "预约"
        : (submitLabel ?? "发送");
  return (
    <InputGroup className={styles.composer} aria-label="编辑消息" data-chat-composer="">
      {children}
      <div className={styles.footrow}>
        {controls}
        {canStop && canSend && (
          <IconButton
            className={styles.stop}
            type="button"
            disabled={disabled}
            aria-label="停止生成"
            title="停止生成"
            onClick={() => onStop()}
          >
            <Square aria-hidden fill="currentColor" />
          </IconButton>
        )}
        <IconButton
          key={stop ? "stop" : "send"}
          variant="default"
          className={styles.send}
          title={action}
          aria-label={action}
          type={stop ? "button" : "submit"}
          loading={sending && !stop}
          onClick={stop ? () => onStop() : undefined}
          disabled={disabled || (!canStop && !canSend)}
        >
          {stop ? (
            <Square aria-hidden fill="currentColor" />
          ) : scheduled ? (
            <Clock3 aria-hidden />
          ) : (
            <ArrowUp aria-hidden />
          )}
        </IconButton>
      </div>
    </InputGroup>
  );
}
