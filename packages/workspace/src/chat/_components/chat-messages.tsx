import { useContext, useEffect, useRef, useState } from "react";
import {
  Check,
  CircleAlert,
  CircleStop,
  Copy,
  LoaderCircle,
  Paperclip,
  RefreshCw,
} from "lucide-react";
import { Bubble, BubbleContent } from "@best/ui/bubble";
import { Message, MessageContent, MessageHeader } from "@best/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@best/ui/message-scroller";
import type { ChatMessage } from "@best/contracts";
import { CopyTextContext } from "../_lib/copy-text";
import { MessageFind } from "./message-find";
import { MessageParts } from "./message-parts";
import { displayParts } from "../_lib/chat-activity";
import { answerBlocks } from "../_lib/activity-groups";
import type { ChatViewProps } from "../_lib/chat-view";
import { cloudRailTurns } from "../_lib/rail-turns";
import { useChatPluginTasks } from "../../_components/plugin-workspace/task-context";
import { ScrollerTurnRail } from "./scroller-turn-rail";
import { MessageTasks } from "./message-tasks";
import { Reply } from "./markdown";
import { CodeAttachmentContext } from "./markdown-code";
import { addCodeAttachment } from "./code-attachment";
import { GeneratedFiles } from "./file-library/generated-files";
import { CloudVisualization } from "./file-library/cloud-visualization";
import contextStyles from "./message-attachments.module.css";
import { MessageActivity } from "./message-activity";
import { CloudExecutionImages } from "./cloud-execution-images";
import styles from "./chat.module.css";

export function ChatQuestion({
  content,
  attachmentNames,
}: Pick<ChatMessage, "content" | "attachmentNames">) {
  return (
    <Message align="end" role="group" aria-label="你">
      <Bubble className={styles.bubble} align="end" variant="secondary">
        <BubbleContent className={styles.question}>
          {!!attachmentNames?.length && (
            <span
              role="group"
              aria-label="本轮附件"
              className={contextStyles.names}
            >
              {attachmentNames.map((name, index) => (
                <span key={index} title={name}>
                  <Paperclip size={13} aria-hidden />
                  <bdi>{name}</bdi>
                </span>
              ))}
            </span>
          )}
          {content}
        </BubbleContent>
      </Bubble>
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
        <Reply
          className={styles.reply}
          content={content}
          status={streaming ? "generating" : "completed"}
          allowLinks={allowLinks}
        />
      </MessageContent>
    </Message>
  );
}

export function MessageColumn({ children }: { children: React.ReactNode }) {
  return <div className={styles.log}>{children}</div>;
}

type ReplyAction = {
  label: string;
  icon: React.ReactNode;
  onClick(): void;
  disabled?: boolean;
};

export function CopyReply({
  content,
  action,
  actions = action ? [action] : [],
}: {
  content: string;
  action?: ReplyAction;
  actions?: readonly (ReplyAction | undefined)[];
}) {
  const copyText = useContext(CopyTextContext);
  const [feedback, setFeedback] = useState("");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    let result = "已复制回复";
    try {
      await copyText(content);
    } catch {
      result = "复制失败，请手动选择并复制";
    }
    setFeedback(result);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setFeedback(""), 2200);
  }

  return (
    <div className={styles.actions}>
      <button
        type="button"
        className={styles.icon}
        aria-label="复制回复"
        title="复制回复"
        data-best-copy-text=""
        onClick={copy}
      >
        {feedback === "已复制回复" ? (
          <Check aria-hidden />
        ) : (
          <Copy aria-hidden />
        )}
      </button>
      {actions.map((item) => item && (
        <button
          key={item.label}
          type="button"
          className={styles.icon}
          aria-label={item.label}
          title={item.label}
          disabled={item.disabled}
          onClick={item.onClick}
        >
          {item.icon}
        </button>
      ))}
      <span role="status">{feedback}</span>
    </div>
  );
}

function RetryButton({
  checking,
  retry,
  question,
}: {
  checking: boolean;
  retry: () => "checking" | void;
  question: boolean;
}) {
  const [missed, setMissed] = useState(false);
  const label = question ? "重试原问题" : "重试";
  // Keep the same target from press to release. Never queue a blocked click.
  return (
    <>
      <button
        type="button"
        title="使用这条回复原来的模型重试"
        aria-disabled={checking}
        onClick={() => {
          if (checking || retry() === "checking") setMissed(true);
        }}
      >
        <RefreshCw
          aria-hidden
          pointerEvents="none"
          className={checking ? styles.spin : undefined}
        />
        {checking ? (question ? "核对权限中" : "核对中") : label}
      </button>
      {missed && (
        <span>{checking ? "尚未发送" : "未发送，请再次点击重试"}</span>
      )}
    </>
  );
}

function Answer({
  message,
  modelName,
  confirmation,
  retry,
  checking,
  attachments = [],
  onAttachmentsChange,
  active = true,
}: {
  message: ChatMessage;
  modelName?: string;
  confirmation?: ChatViewProps["confirmation"];
  retry?: () => "checking" | void;
  checking: boolean;
  attachments?: ChatViewProps["attachments"];
  onAttachmentsChange?: ChatViewProps["onAttachmentsChange"];
  active?: boolean;
}) {
  const { status, content } = message;
  const retryQuestion = !!message.redacted && message.retryable === true;
  const parts = retryQuestion ? [] : renderParts(message);
  const blocks = retryQuestion ? [] : answerBlocks(message, confirmation);
  const activity = new Map(blocks.flatMap((block) =>
    block.type === "activity-group" ? [[block.id, block] as const] : []));
  const activeGroup =
    status === "generating"
      ? blocks.findLast(
          (block) =>
            block.type === "activity-group" &&
            (block.status === "pending" || block.status === "running"),
        )
      : undefined;
  const activityStatus =
    activeGroup?.type === "activity-group" ? activeGroup.label : undefined;
  const generatedFiles =
    active &&
    !message.redacted &&
    status === "completed" &&
    message.generatedFiles?.length
      ? message.generatedFiles
      : undefined;
  return (
    <Message role="group" aria-label="Best">
      <MessageContent className={styles.answer}>
        {(modelName || message.skill || status === "generating") && (
          <MessageHeader
            className={styles.byline}
            data-announcement-only={
              activityStatus && !message.skill && !modelName ? "" : undefined
            }
          >
            {modelName && (
              <bdi className={styles.replyModel} title={modelName}>
                {modelName}
              </bdi>
            )}
            {message.skill && (
              <span className={styles.usedSkill} title={message.skill.name}>
                已使用技能 · <bdi>{message.skill.name}</bdi>
              </span>
            )}
            {status === "generating" && (
              <span
                role="status"
                data-activity-announcement=""
                className={activityStatus ? "sr-only" : styles.generating}
              >
                {!activityStatus && (
                  <LoaderCircle aria-hidden className={styles.spin} />
                )}
                {activityStatus ?? "正在生成…"}
              </span>
            )}
          </MessageHeader>
        )}
        <MessageParts
          parts={parts}
          renderers={{
            markdown: (part) => <Reply className={styles.reply} content={part.text} status={status} />,
            activity: (items) => {
              const group = activity.get(items[0].id);
              return group && <MessageActivity group={group} />;
            },
            image: (_, items) => active && !message.redacted ? (
              <CloudExecutionImages messageId={message.id} ids={items.map((item) => item.artifactId)} />
            ) : null,
            visualization: (part) => {
              const file = generatedFiles?.find((item) => item.id === part.artifactId);
              if (!file) return null;
              return (
                <>
                  {active && !message.redacted && <CloudVisualization file={file} />}
                  <GeneratedFiles files={[file]} attachments={attachments} onAttachmentsChange={onAttachmentsChange} />
                </>
              );
            },
            file: (_, items) => {
              const files = items.flatMap((part) =>
                generatedFiles?.filter((file) => file.id === part.artifactId) ?? []);
              return files.length ? (
                <GeneratedFiles files={files} attachments={attachments} onAttachmentsChange={onAttachmentsChange} />
              ) : null;
            },
            notice: (part) => <p className={styles.status}>{part.text}</p>,
            approval: (part) => <p className={styles.status}>{part.title}</p>,
          }}
        />
        {!generatedFiles && !parts.length && (message.redacted || status === "completed") && (
          <p className={retryQuestion ? undefined : styles.status}>
            {retryQuestion
              ? "本次回答已隐藏，已选工具仍会正常执行。"
              : message.redacted
                ? "当前无权查看此回答"
                : "未返回内容"}
          </p>
        )}
        {(status === "failed" || status === "stopped") && (
          <div
            className={styles.state}
            role="status"
            data-failed={status === "failed"}
          >
            {status === "failed" ? (
              <>
                <CircleAlert aria-hidden />
                生成失败
              </>
            ) : (
              <>
                <CircleStop aria-hidden />
                已停止生成
              </>
            )}
            {retry && (
              <RetryButton
                checking={checking}
                retry={retry}
                question={retryQuestion}
              />
            )}
          </div>
        )}
        {!message.redacted && content && status !== "generating" && (
          <CopyReply content={content} />
        )}
      </MessageContent>
    </Message>
  );
}

type MessagesProps = Pick<
  ChatViewProps,
  | "userId"
  | "model"
  | "attachments"
  | "onAttachmentsChange"
  | "sendDisabled"
  | "tools"
  | "messages"
  | "searchExcerpt"
  | "searchTarget"
  | "onCloseSearch"
  | "conversationId"
  | "confirmation"
  | "pluginHistory"
  | "sending"
  | "loadingMessages"
  | "loadingOlderMessages"
  | "hasOlderMessages"
  | "onOlderMessages"
  | "onRetry"
  | "retryableId"
  | "checkingRetryId"
  | "error"
> & {
  active?: boolean;
};

function renderParts(message: ChatMessage) {
  const source = displayParts(message);
  if (!source.some((part) => part.type === "tool" && part.activity?.data.kind === "subagent"))
    return source;
  const result: typeof source = [];
  let hidden = false;
  for (const part of source) {
    if (part.type === "tool" && part.activity?.data.kind === "subagent") {
      hidden = true;
      continue;
    }
    const previous = result[result.length - 1];
    if (hidden && part.type === "markdown" && previous?.type === "markdown") {
      result[result.length - 1] = { ...previous, text: previous.text + part.text };
    } else {
      result.push(part);
    }
    hidden = false;
  }
  return result;
}

export function ChatMessages({
  userId,
  model,
  attachments = [],
  onAttachmentsChange,
  sendDisabled,
  tools,
  messages,
  searchTarget,
  searchExcerpt,
  onCloseSearch,
  conversationId,
  confirmation,
  pluginHistory,
  sending,
  loadingMessages,
  loadingOlderMessages,
  hasOlderMessages,
  onOlderMessages,
  onRetry,
  retryableId,
  checkingRetryId,
  error,
  active = true,
}: MessagesProps) {
  const tasks = useChatPluginTasks();
  const viewport = useRef<HTMLDivElement>(null);
  const names = new Map(
    model?.kind === "select"
      ? model.options.map((item) => [item.id, item.name])
      : [],
  );
  const last = messages.at(-1);
  const waiting = sending && last?.status !== "generating";
  const activeConfirmation =
    sending &&
    last?.role === "assistant" &&
    last.status === "generating" &&
    !last.redacted &&
    last.conversationId === conversationId &&
    confirmation?.preview.conversationId === conversationId &&
    confirmation.preview.assistantId === last.id
      ? confirmation
      : undefined;
  const canAddGeneratedFiles =
    active &&
    !sending &&
    !sendDisabled &&
    !tools?.plugin &&
    !tools?.selected.length &&
    !tools?.pluginExpired &&
    !!onAttachmentsChange;
  const railTurns = cloudRailTurns(messages, conversationId);
  const railScope = JSON.stringify(["cloud", userId, conversationId]);
  if (!messages.length) {
    return (
      <div className={styles.status} role="status">
        {loadingMessages
          ? "正在加载消息…"
          : waiting
            ? "正在发送…"
            : !error && "还没有消息"}
      </div>
    );
  }

  return (
    <CodeAttachmentContext.Provider
      value={
        onAttachmentsChange
          ? (element, source, language) => {
              if (sending) return "排队仅支持文字，请等本轮回答结束。";
              if (sendDisabled) return "请等待当前会话可发送后再添加。";
              if (tools?.plugin || tools?.selected.length || tools?.pluginExpired)
                return "请先移除本轮工具，附件须单独发送。";
              return addCodeAttachment(
                element,
                source,
                language,
                attachments,
                onAttachmentsChange,
              );
            }
          : undefined
      }
    >
      <MessageScrollerProvider autoScroll defaultScrollPosition="end">
        <MessageScroller
          className={styles.messages + " " + contextStyles.messages}
        >
          <MessageScrollerViewport
            ref={viewport}
            className={styles.viewport}
            aria-label="消息记录"
            preserveScrollOnPrepend
          >
            {/* Keep the paging control outside the first message's scroll anchor. */}
            {hasOlderMessages && (
              <button
                className={styles.more}
                disabled={loadingOlderMessages}
                onClick={onOlderMessages}
              >
                {loadingOlderMessages ? "正在加载…" : "加载更早消息"}
              </button>
            )}
            <MessageScrollerContent className={styles.log}>
              {searchExcerpt && (
                <section className={styles.excerpt} data-message-container={searchExcerpt.id}>
                  <div className={styles.status}>较早的搜索结果 · 以下为命中消息</div>
                  {searchExcerpt.role === "user" ?
                    <ChatQuestion content={searchExcerpt.content} attachmentNames={searchExcerpt.attachmentNames} /> :
                    <Answer message={searchExcerpt} checking={false} active={active} />}
                  <button type="button" className={styles.more} onClick={() => {
                    onCloseSearch?.();
                    const view = viewport.current;
                    if (view) view.scrollTop = view.scrollHeight;
                  }}>返回最新消息</button>
                </section>
              )}
              {messages.map((message) => (
                <MessageScrollerItem
                  key={message.id}
                  messageId={message.id}
                  className={styles.item}
                  data-message-container={message.id}
                  data-role={message.role}
                  data-turn-id={
                    message.role === "user" ? message.id : undefined
                  }
                >
                  {message.role === "user" ? (
                    <ChatQuestion
                      content={message.parts?.filter((part) => part.type === "markdown").map((part) => part.text).join("") ?? message.content}
                      attachmentNames={message.parts?.filter((part) => part.type === "file").map((part) => part.name) ?? message.attachmentNames}
                    />
                  ) : (
                    <Answer
                      message={message}
                      active={active}
                      modelName={
                        message.modelId && !message.redacted
                          ? (names.get(message.modelId) ?? "原模型不可用")
                          : undefined
                      }
                      confirmation={
                        message === last ? activeConfirmation : undefined
                      }
                      checking={checkingRetryId === message.id}
                      retry={
                        !sending &&
                        (retryableId === message.id ||
                          checkingRetryId === message.id)
                          ? () => onRetry(message.id)
                          : undefined
                      }
                      attachments={attachments}
                      onAttachmentsChange={
                        canAddGeneratedFiles &&
                        message.role === "assistant" &&
                        message.conversationId === conversationId
                          ? onAttachmentsChange
                          : undefined
                      }
                    />
                  )}
                  {tasks &&
                    tasks.entries.length > 0 &&
                    conversationId === message.conversationId &&
                    pluginHistory?.has(message) && (
                      <MessageTasks
                        tasks={tasks}
                        conversationId={conversationId}
                        messageId={message.id}
                      />
                    )}
                </MessageScrollerItem>
              ))}
              {waiting && (
                <div role="status" className={styles.generating}>
                  <LoaderCircle aria-hidden className={styles.spin} />
                  正在等待回复…
                </div>
              )}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageFind
            viewport={viewport}
            target={searchTarget}
            active={active}
            onClose={onCloseSearch}
            onMore={hasOlderMessages && !loadingOlderMessages ? onOlderMessages : undefined}
            read={() => (searchExcerpt ? [searchExcerpt, ...messages] : messages)
              .filter((message) => !message.redacted)
              .map((message) => ({ id: message.id, role: message.role, parts: displayParts(message) }))}
          />
          <ScrollerTurnRail
            turns={railTurns}
            viewport={viewport}
            active={active}
            scope={railScope}
          />
          <MessageScrollerButton
            className={styles.jump}
            aria-label="跳到最新消息"
            title="跳到最新消息"
            behavior="auto"
          />
        </MessageScroller>
      </MessageScrollerProvider>
    </CodeAttachmentContext.Provider>
  );
}
