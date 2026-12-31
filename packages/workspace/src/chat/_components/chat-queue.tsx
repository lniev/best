import { IconButton } from "@best/ui/button";
import { X } from "lucide-react";
import styles from "./chat-queue.module.css";

type QueueItem = { id: string; text: string; detail?: string };

export function ChatQueue({
  items, cancel, disabled, limit,
}: {
  items: readonly QueueItem[];
  cancel(id: string): void;
  disabled?: boolean;
  limit?: number;
}) {
  if (!items.length) return null;
  return (
    <section className={styles.queue} aria-label="待发送消息">
      <div className={styles.heading} role="status">
        <strong>排队中 · {items.length}{limit && `/${limit}`}</strong>
        <span>当前任务完成后按顺序发送</span>
      </div>
      <ol className={styles.items}>
        {items.map(({ id, text, detail }, index) => (
          <li key={id} className={styles.item}>
            <bdi title={text}>{text || "附加内容"}</bdi>
            {detail && <span title={detail}>{detail}</span>}
            <IconButton
              type="button"
              title="移出队列"
              aria-label={`移出队列，第 ${index + 1} 条`}
              disabled={disabled}
              onClick={() => cancel(id)}
            >
              <X aria-hidden />
            </IconButton>
          </li>
        ))}
      </ol>
    </section>
  );
}
