import { useRef, useState } from "react";
import { FeedbackState } from "../../_components/feedback";
import { RefreshCw } from "lucide-react";
import { Button } from "@best/ui/button";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@best/ui/message-scroller";
import type { ChatMessage } from "@best/contracts";
import { MessageFind } from "./message-find";
import { MessageNotice, MessageParts } from "./message-parts";
import { ChatQuestion, CloudReply, CopyReply, ReplyBody, ReplyProgress } from "./message-view";
import { useCloudViewer } from "../_hooks/use-cloud-viewer";
import { inlineCloudParts, inlineCloudSubagents } from "../_lib/cloud-subagents";
import { inProgress, type SubagentItem } from "../_lib/subagent-activity";
import { SubagentActivity } from "./subagent-activity";
import { answerBlocks, currentActivityGroup } from "../_lib/activity-groups";
import type { ChatViewProps } from "../_lib/chat-view";
import { cloudRailTurns } from "../_lib/rail-turns";
import { useChatPluginTasks } from "../../_components/plugin-workspace/task-context";
import { TurnChangeSummary } from "../../_components/tools/turn-change-summary";
import { escapeSummaryControls } from "../_lib/summary-text";
import { ScrollerTurnRail } from "./scroller-turn-rail";
import { MessageTasks } from "./message-tasks";
import { CodeAttachmentContext } from "./markdown-code";
import { addCodeAttachment } from "./code-attachment";
import { GeneratedFiles } from "./file-library/generated-files";
import { CloudVisualization } from "./file-library/cloud-visualization";
import contextStyles from "./message-attachments.module.css";
import { MessageActivity } from "./message-activity";
import { CloudExecutionImages } from "./cloud-execution-images";
import styles from "./chat.module.css";

export { ChatAnswer, ChatAttachments, ChatQuestion, ChatReplyMeta, CopyReply, MessageColumn, ReplyProgress } from "./message-view";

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
      <Button
        variant="outline"
        size="sm"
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
      </Button>
      {missed && (
        <span>{checking ? "尚未发送" : "未发送，请再次点击重试"}</span>
      )}
    </>
  );
}

function hasReplyActions(message: ChatMessage) {
  return message.role === "assistant" && !message.redacted && !!message.content && message.status !== "generating";
}

function Answer({
  message,
  latest = false,
  modelName,
  subagents,
  confirmation,
  retry,
  checking,
  attachments = [],
  onAttachmentsChange,
  active = true,
}: {
  message: ChatMessage;
  latest?: boolean;
  modelName?: string;
  subagents?: readonly SubagentItem[];
  confirmation?: ChatViewProps["confirmation"];
  retry?: () => "checking" | void;
  checking: boolean;
  attachments?: ChatViewProps["attachments"];
  onAttachmentsChange?: ChatViewProps["onAttachmentsChange"];
  active?: boolean;
}) {
  const { status, content } = message;
  const retryQuestion = !!message.redacted && message.retryable === true;
  const { parts, anchor } = retryQuestion
    ? { parts: [], anchor: undefined }
    : inlineCloudParts(message, !!subagents?.length);
  const blocks = retryQuestion ? [] : answerBlocks(message, confirmation, false, anchor);
  const activity = new Map(blocks.flatMap((block) =>
    block.type === "activity-group" ? [[block.id, block] as const] : []));
  const activeGroup = status === "generating" ? currentActivityGroup(blocks) : undefined;
  const activityStatus = activeGroup?.label ?? (confirmation && "等待确认");
  const motion = active && status === "generating" && !confirmation;
  const tail = parts.at(-1);
  // The inline group announces its own status while children are working.
  const showGenerating = status === "generating" &&
    (!!activityStatus || !subagents?.some(inProgress));
  const generatedFiles =
    active &&
    !message.redacted &&
    status === "completed" &&
    message.generatedFiles?.length
      ? message.generatedFiles
      : undefined;
  return (
    <CloudReply
      model={modelName}
      skill={message.skill?.name}
      status={status}
      generating={showGenerating}
      activity={activityStatus}
      streamingText={tail?.type === "markdown" ? tail.text : undefined}
      retry={retry && (
        <RetryButton checking={checking} retry={retry} question={retryQuestion} />
      )}
      actions={hasReplyActions(message) && <CopyReply content={content} latest={latest} />}
    >
      <MessageParts
        parts={parts}
        isolate={anchor ? (part) => part.id === anchor : undefined}
        renderers={{
          markdown: (part) => <ReplyBody content={part.text} status={status} />,
          activity: (items) => {
            if (items[0].id === anchor && subagents)
              return <SubagentActivity items={subagents} active={active} motion={motion && !activeGroup} />;
            const group = activity.get(items[0].id);
            return group && <MessageActivity group={group} motion={motion && group === activeGroup} />;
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
          // Cloud records contain file names only. A changeSetId cannot grant
          // local file access or authorize an undo.
          file_changes: part => status !== "generating" && !message.redacted && part.files.length > 0 ? (
            <TurnChangeSummary
              id={part.changeSetId}
              files={Array.from(new Set(part.files), path => ({ id: path, path: escapeSummaryControls(path) }))}
            />
          ) : null,
          notice: (part) => <MessageNotice level={part.level}>{part.text}</MessageNotice>,
          approval: (part) => <MessageNotice>{part.title}</MessageNotice>,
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
    </CloudReply>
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
  | "inspectorUnavailable"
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
  inspectorUnavailable,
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
  const viewer = useCloudViewer(userId);
  const displayed = searchExcerpt ? [searchExcerpt, ...messages] : messages;
  const subagents = inlineCloudSubagents(
    displayed,
    active && viewer.current && !loadingMessages && !inspectorUnavailable
      ? conversationId
      : null,
    model,
  );
  const agentsFor = (message: ChatMessage) =>
    message.conversationId === conversationId && !message.redacted
      ? subagents.get(message.id)
      : undefined;
  const viewport = useRef<HTMLDivElement>(null);
  const names = new Map(
    model?.kind === "select"
      ? model.options.map((item) => [item.id, item.name])
      : [],
  );
  const last = messages.at(-1);
  const latestReply = messages.findLast(hasReplyActions);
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
    // The composer already presents the error and its action. Preserve the
    // thread's space so a failed history request doesn't move the input.
    if (error && !loadingMessages && !waiting) return <div className={styles.messageState} aria-hidden />;
    if (waiting && !loadingMessages) return <div className={styles.messageState}><ReplyProgress /></div>;
    return (
      <FeedbackState className={styles.messageState} tone={loadingMessages ? "loading" : "empty"}
        title={loadingMessages ? "正在加载消息…" : "还没有消息"} />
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
              <Button variant="ghost"
                type="button"
                className={styles.more}
                disabled={loadingOlderMessages}
                onClick={onOlderMessages}
              >
                {loadingOlderMessages ? "正在加载…" : "加载更早消息"}
              </Button>
            )}
            <MessageScrollerContent className={styles.log}>
              {searchExcerpt && (
                <section className={styles.excerpt} data-message-container={searchExcerpt.id}>
                  <div className={styles.status}>较早的搜索结果 · 以下为命中消息</div>
                  {searchExcerpt.role === "user" ?
                    <ChatQuestion content={searchExcerpt.content} parts={searchExcerpt.parts} attachmentNames={searchExcerpt.attachmentNames} /> :
                    <Answer
                      message={searchExcerpt}
                      subagents={agentsFor(searchExcerpt)}
                      checking={false}
                      active={active}
                    />}
                  <Button variant="ghost" type="button" className={styles.more} onClick={() => {
                    onCloseSearch?.();
                    const view = viewport.current;
                    if (view) view.scrollTop = view.scrollHeight;
                  }}>返回最新消息</Button>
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
                      parts={message.parts}
                      attachmentNames={message.attachmentNames}
                    />
                  ) : (
                    <Answer
                      message={message}
                      latest={message === latestReply}
                      subagents={agentsFor(message)}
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
              {waiting && <ReplyProgress />}
            </MessageScrollerContent>
          </MessageScrollerViewport>
          <MessageFind
            key={railScope}
            viewport={viewport}
            target={searchTarget}
            active={active}
            onClose={onCloseSearch}
            onMore={hasOlderMessages && !loadingOlderMessages ? onOlderMessages : undefined}
            read={() => displayed
              .filter((message) => !message.redacted)
              .map((message) => ({
                id: message.id,
                role: message.role,
                parts: inlineCloudParts(message, !!agentsFor(message)?.length).parts,
              }))}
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
