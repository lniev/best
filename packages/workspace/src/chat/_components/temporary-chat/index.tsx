"use client";

import { useRef, type KeyboardEvent } from "react";
import {
  CircleAlert,
  CircleStop,
  LoaderCircle,
  LogOut,
  MessageCircleDashed,
  RefreshCw,
} from "lucide-react";
import { Message, MessageContent, MessageHeader } from "@best/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@best/ui/message-scroller";
import { ChatInput, ChatTextArea } from "../chat-input";
import { ChatQuestion, CopyReply } from "../chat-messages";
import { Reply } from "../markdown";
import { ChatModelControl } from "../chat-model";
import { usageCommand, useCloudContext } from "../cloud-context";
import { ContextUsagePopover } from "../context-usage";
import { ScrollerTurnRail } from "../scroller-turn-rail";
import styles from "../chat.module.css";
import own from "./temporary.module.css";
import { useTemporaryChat } from "./use-temporary-chat";
import type { TemporaryTurn } from "./use-temporary-chat";

const RAIL_TEXT_CHARS = 160;
const RAIL_ANSWER_CHARS = 200;

function railSummary(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? trimmed.slice(0, limit) : trimmed;
}

function railAnswer(turn: TemporaryTurn): string {
  if (turn.status === "generating") return "等待回答…";
  const text = railSummary(turn.answer, RAIL_ANSWER_CHARS);
  if (text) return text;
  if (turn.status === "stopped") return "已停止生成";
  if (turn.status === "failed") return "生成失败";
  return "";
}

function Answer({ turn }: { turn: TemporaryTurn }) {
  const status = turn.status;
  const streaming = status === "generating";
  return (
    <Message role="group" aria-label="Best">
      <MessageContent className={styles.answer}>
        {(turn.modelName || streaming) && (
          <MessageHeader className={styles.byline}>
            {turn.modelName && (
              <bdi className={styles.replyModel} title={turn.modelName}>
                {turn.modelName}
              </bdi>
            )}
            {streaming && (
              <span role="status" className={styles.generating}>
                <LoaderCircle aria-hidden className={styles.spin} />
                正在生成…
              </span>
            )}
          </MessageHeader>
        )}
        {turn.answer && (
          <Reply
            className={styles.reply}
            content={turn.answer}
            status={streaming ? "generating" : "completed"}
            allowLinks={false}
          />
        )}
        {!turn.answer && status === "completed" && (
          <p className={styles.status}>未返回内容</p>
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
          </div>
        )}
        {turn.answer && !streaming && <CopyReply content={turn.answer} />}
      </MessageContent>
    </Message>
  );
}

export function TemporaryChat({ onClose, desktopHeader }: { onClose: () => void; desktopHeader?: boolean }) {
  const chat = useTemporaryChat(onClose);
  const form = useRef<HTMLFormElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const context = useCloudContext({
    owner: chat.owner,
    field,
    items: chat.items,
    change: chat.change,
    disabled: chat.sending,
    draft: chat.draft,
    edit: chat.edit,
    commands: [{ ...usageCommand, run: () => usageTrigger.current?.click() }],
    temporary: true,
  });
  const canSend =
    !context.menuOpen &&
    !context.pending &&
    !chat.sending &&
    chat.model?.kind === "select" &&
    !!chat.model.selected &&
    !chat.model.revoked &&
    (!!chat.draft.trim() || chat.items.length > 0);
  const empty = chat.turns.length === 0;
  const railTurns =
    chat.turns.length >= 2
      ? chat.turns.map((turn) => ({
          id: turn.id,
          question: railSummary(turn.content, RAIL_TEXT_CHARS),
          answer: railAnswer(turn),
        }))
      : [];

  function submit() {
    if (!canSend || composing.current) return;
    chat.send();
    field.current?.focus({ preventScroll: true });
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      composing.current
    )
      return;
    if (context.onKeyDown(event)) return;
    if (event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  }

  return (
    <div className={own.root} data-model-pane="">
      {!desktopHeader && <header className={styles.header}>
        <div className={own.heading}>
          <MessageCircleDashed aria-hidden className={own.titleIcon} />
          临时聊天
        </div>
        <button
          type="button"
          className={own.exit}
          onClick={chat.close}
          title="退出临时聊天"
        >
          <LogOut aria-hidden />
          退出
        </button>
      </header>}
      {empty ? (
        <div className={own.empty} role="group" aria-label="临时聊天">
          <MessageCircleDashed aria-hidden className={own.emptyIcon} />
          <span className={own.emptyTitle}>临时聊天</span>
          <p>对话不会保存在历史中，附件不会存入文件库。退出后内容将清空。</p>
        </div>
      ) : (
        <MessageScrollerProvider autoScroll defaultScrollPosition="end">
          <MessageScroller className={styles.messages}>
            <MessageScrollerViewport
              ref={viewport}
              className={styles.viewport}
              aria-label="临时聊天记录"
            >
              <MessageScrollerContent className={styles.log}>
                {chat.turns.map((turn) => (
                  <MessageScrollerItem
                    key={turn.id}
                    messageId={turn.id}
                    className={styles.item}
                    data-role="assistant"
                    data-turn-id={turn.id}
                  >
                    <ChatQuestion
                      content={turn.content}
                      attachmentNames={turn.names}
                    />
                    <div className={own.answer}>
                      <Answer turn={turn} />
                    </div>
                  </MessageScrollerItem>
                ))}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <ScrollerTurnRail
              turns={railTurns}
              viewport={viewport}
              active={true}
            />
            <MessageScrollerButton
              className={styles.jump}
              aria-label="跳到最新消息"
              title="跳到最新消息"
              behavior="auto"
            />
          </MessageScroller>
        </MessageScrollerProvider>
      )}
      <div className={styles.dock} {...context.dropProps}>
        <div className={styles.column}>
          {!empty && (
            <p className={own.notice} role="note">
              临时对话不保存在历史中，退出后内容将清空。
            </p>
          )}
          {chat.error && (
            <div role="alert" className={styles.alert}>
              <span>{chat.error}</span>
              <button
                type="button"
                onClick={chat.reload}
                disabled={chat.sending}
              >
                <RefreshCw aria-hidden />
                重新加载
              </button>
            </div>
          )}
          <form
            ref={form}
            onBlur={() => {
              composing.current = false;
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
            }}
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <ChatInput
              sending={chat.sending}
              canSend={canSend}
              canStop={chat.sending}
              onStop={chat.stop}
              controls={
                <>
                  {context.tools}
                  <ContextUsagePopover
                    triggerRef={usageTrigger}
                    usage={chat.usage}
                    managed
                  />
                  <ChatModelControl
                    form={form}
                    model={chat.model}
                    onSelectModel={chat.selectModel}
                    onReloadModels={chat.reload}
                    sending={chat.sending}
                  />
                </>
              }
            >
              {context.beforeInput}
              <ChatTextArea
                {...context.textareaProps}
                ref={field}
                rows={1}
                value={chat.draft}
                autoComplete="off"
                aria-label="消息内容"
                readOnly={chat.model?.kind === "empty"}
                placeholder={
                  chat.model?.kind === "empty"
                    ? "暂无可用模型"
                    : "输入消息，按 Enter 发送"
                }
                enterKeyHint="enter"
                onChange={(event) => chat.edit(event.target.value)}
                onKeyDown={keyDown}
              />
            </ChatInput>
          </form>
        </div>
      </div>
    </div>
  );
}
