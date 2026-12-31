import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Check, CircleAlert, CircleStop, Copy } from "lucide-react";
import { Bubble, BubbleContent } from "@best/ui/bubble";
import { Button, IconButton } from "@best/ui/button";
import { Message, MessageContent, MessageFooter, MessageHeader } from "@best/ui/message";
import type { ChatMessage } from "@best/contracts";
import { EveronMark, EveronSpinner } from "../../brand";
import { CopyTextContext } from "../_lib/copy-text";
import { Reply } from "./markdown";
import { fileIcon } from "./file-library/file-kind";
import contextStyles from "./message-attachments.module.css";
import styles from "./chat.module.css";

type ChatAttachment = {
  name: string;
  partId?: string;
  onOpen?(): void;
  disabled?: boolean;
};

export function ChatAttachments({ items }: { items: readonly ChatAttachment[] }) {
  if (!items.length) return null;
  return (
    <div role="group" aria-label="本轮附件" className={contextStyles.names}>
      {items.map(({ name, partId, onOpen, disabled }, index) => {
        const Icon = fileIcon(name);
        return onOpen ? (
          <Button
            key={partId ?? index}
            variant="outline"
            type="button"
            data-message-part={partId}
            disabled={disabled}
            title={"打开当前文件 " + name}
            aria-label={"预览文件 " + name}
            onClick={onOpen}
          >
            <Icon aria-hidden />
            <bdi>{name}</bdi>
          </Button>
        ) : (
          <span key={partId ?? index} data-message-part={partId} title={name}>
            <Icon aria-hidden />
            <bdi>{name}</bdi>
          </span>
        );
      })}
    </div>
  );
}

export function ChatQuestion({
  content,
  attachmentNames,
  parts,
}: Pick<ChatMessage, "content" | "attachmentNames" | "parts">) {
  const files = parts?.filter(part => part.type === "file");
  const items = files?.length
    ? files.map(({ id, name }) => ({ partId: id, name }))
    : attachmentNames?.map(name => ({ name }));
  return (
    <Message align="end" role="group" aria-label="你" className={styles.prompt}>
      {content && (
        <Bubble className={styles.bubble} align="end" variant="secondary">
          <BubbleContent className={styles.question}>{content}</BubbleContent>
        </Bubble>
      )}
      {items && <ChatAttachments items={items} />}
    </Message>
  );
}

export function ChatReplyMeta({
  agent,
  icon,
  model,
  tone = "muted",
  status,
  children,
}: {
  agent: string;
  icon?: ReactNode;
  model?: string;
  tone?: "muted" | "active" | "warning" | "danger";
  status?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <MessageHeader className={styles.byline}>
      <strong className={styles.replyAgent}>
        {icon}
        <bdi title={agent}>{agent}</bdi>
      </strong>
      {model && <bdi className={styles.replyModel} title={model}>{model}</bdi>}
      {status && <span role="status" className={styles.replyStatus} data-tone={tone}>{status}</span>}
      {children}
    </MessageHeader>
  );
}

// Host capabilities (links, retries and attachments) are supplied by the
// conversation. The view never infers them from saved message content.
export function ReplyBody({
  content,
  status,
  allowLinks,
}: Pick<ChatMessage, "content" | "status"> & { allowLinks?: boolean }) {
  return <Reply className={styles.reply} content={content} status={status} allowLinks={allowLinks} />;
}

// Text deltas are progress in their own right. Only show the waiting indicator
// after a quiet interval, without scheduling a re-render for every token.
export function ReplyProgress({ streamingText }: { streamingText?: string }) {
  const [quietText, setQuietText] = useState<string>();
  useEffect(() => {
    if (!streamingText) return;
    const timer = window.setTimeout(() => setQuietText(streamingText), 1200);
    return () => window.clearTimeout(timer);
  }, [streamingText]);
  if (streamingText && streamingText !== quietText) return null;
  return (
    <div className={styles.replyProgress} role="status" data-reply-progress="">
      <EveronSpinner />
      处理中…
    </div>
  );
}

export function CloudReply({
  model,
  status,
  skill,
  generating,
  activity,
  streamingText,
  children,
  retry,
  actions,
}: {
  model?: string;
  status: ChatMessage["status"];
  skill?: string;
  generating: boolean;
  activity?: string;
  streamingText?: string;
  children: ReactNode;
  retry?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <Message role="group" aria-label="Everon" data-reply-turn="">
      <MessageContent className={styles.answer}>
        {(model || skill || generating) && (
          <ChatReplyMeta
            agent="Everon Cloud"
            icon={<EveronMark />}
            model={model}
            tone="active"
            status={generating && activity && (
              <span data-activity-announcement="" className="sr-only">{activity}</span>
            )}
          >
            {skill && (
              <span className={styles.usedSkill} title={skill}>
                已使用技能 · <bdi>{skill}</bdi>
              </span>
            )}
          </ChatReplyMeta>
        )}
        {children}
        {status === "generating" && generating && !activity && <ReplyProgress streamingText={streamingText} />}
        {(status === "failed" || status === "stopped") && (
          <div className={styles.state} role="status" data-failed={status === "failed"}>
            {status === "failed"
              ? <><CircleAlert aria-hidden />生成失败</>
              : <><CircleStop aria-hidden />已停止生成</>}
            {retry}
          </div>
        )}
        {actions}
      </MessageContent>
    </Message>
  );
}

export function ChatAnswer({
  content,
  streaming,
  allowLinks = true,
}: {
  content: string;
  streaming: boolean;
  allowLinks?: boolean;
}) {
  return (
    <Message role="group" aria-label="Agent">
      <MessageContent className={styles.answer}>
        <ReplyBody
          content={content}
          status={streaming ? "generating" : "completed"}
          allowLinks={allowLinks}
        />
      </MessageContent>
    </Message>
  );
}

export function MessageColumn({ children }: { children: ReactNode }) {
  return <div className={styles.log}>{children}</div>;
}

type ReplyAction = {
  label: string;
  icon: ReactNode;
  onClick(): void;
  disabled?: boolean;
};

export function CopyReply({
  content,
  latest = true,
  action,
  actions = action ? [action] : [],
}: {
  content: string;
  latest?: boolean;
  action?: ReplyAction;
  actions?: readonly (ReplyAction | undefined)[];
}) {
  const copyText = useContext(CopyTextContext);
  const [feedback, setFeedback] = useState("");
  const [copying, setCopying] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    if (copying) return;
    setCopying(true);
    let result = "已复制回复";
    try {
      await copyText(content);
    } catch {
      result = "复制失败，请手动选择并复制";
    }
    setCopying(false);
    setFeedback(result);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFeedback(""), 2200);
  }

  return (
    <MessageFooter
      className={styles.actions}
      data-reply-actions=""
      data-latest={latest}
      data-feedback={feedback ? "" : undefined}
    >
      <IconButton
        type="button"
        aria-label="复制回复"
        title="复制回复"
        data-best-copy-text=""
        aria-busy={copying}
        aria-disabled={copying}
        onClick={copy}
      >
        {feedback === "已复制回复" ? (
          <Check aria-hidden />
        ) : (
          <Copy aria-hidden />
        )}
      </IconButton>
      {actions.map((item) => item && (
        <IconButton
          key={item.label}
          type="button"
          aria-label={item.label}
          title={item.label}
          disabled={item.disabled}
          onClick={item.onClick}
        >
          {item.icon}
        </IconButton>
      ))}
      <span role="status">{feedback}</span>
    </MessageFooter>
  );
}
