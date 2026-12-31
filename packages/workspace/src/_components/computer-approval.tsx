import { useLayoutEffect, useRef } from "react";
import { Hand, Monitor, ShieldCheck } from "lucide-react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { FeedbackState } from "./feedback";
import css from "./computer-approval.module.css";

type Props = {
  agentName?: string;
  action?: string;
  message: string;
  choices: readonly string[];
  pending?: boolean;
  issue?: string;
  onDecide(choice: number | null): void;
  onStop?(): void;
  /** Only a live, host-bound request carries the native gesture attributes. */
  requestId?: string;
};

export function ComputerApprovalDialog({
  agentName, action, message, choices, pending = false, issue,
  onDecide, onStop, requestId,
}: Props) {
  const deny = useRef<HTMLButtonElement>(null);
  const subtitle = [agentName?.trim(), action?.trim()].filter(Boolean).join(" · ");
  const scope = agentName === "Everon Cloud" ? "Everon Cloud" : "本机 Agent";
  const persistent = choices[1] === "始终允许";
  const reject = () => { if (!pending) onDecide(null); };

  useLayoutEffect(() => {
    if (!pending && issue) deny.current?.focus({ preventScroll: true });
  }, [pending, issue]);

  return (
    <Dialog
      title={<span className={css.title}><Monitor aria-hidden />电脑操作授权</span>}
      initialFocus={deny}
      className={css.dialog}
      onClose={reject}
      showClose={false}
      footer={
        <>
          {onStop && (
            <Button type="button" variant="ghost" onClick={onStop}
              className={css.stop} title="停止当前任务，不撤销已记住的授权">
              <Hand aria-hidden />停止并接管
            </Button>
          )}
          <Button ref={deny} type="button" variant="outline"
            data-cua-id={requestId} data-cua-choice={requestId ? "deny" : undefined}
            disabled={pending} onClick={reject}>
            拒绝
          </Button>
          {choices.map((label, index) => (
            <Button key={index} type="button" variant={index === 0 ? "default" : "outline"}
              data-cua-id={requestId} data-cua-choice={requestId ? String(index) : undefined}
              disabled={pending} onClick={event => {
                if (pending || (requestId && !event.nativeEvent.isTrusted)) return;
                onDecide(index);
              }}>
              {label}
            </Button>
          ))}
        </>
      }
    >
      <div className={css.description}>
        {pending && <FeedbackState compact tone="loading" title="正在处理电脑操作请求…" />}
        {!pending && issue && <FeedbackState compact tone="error" title={issue} />}
        {subtitle && <bdi className={css.subtitle}>{subtitle}</bdi>}
        <p className={css.message}>{message}</p>
        <div className={css.scope}>
          <ShieldCheck aria-hidden />
          <div>
            <p>应用内容可能发送给当前模型，工具返回的截图会随对话保留。</p>
            {persistent && (
              <p>选择「始终允许」后，{scope} 在后续任务中也可使用此权限。可在「设置 → 电脑操作」中撤销。</p>
            )}
            {onStop && <p>接管会停止本轮任务，保留已记住的授权。</p>}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
