import { createContext, useContext, useSyncExternalStore } from "react";
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleStop,
  Cloud,
} from "lucide-react";
import type { ChatMessage } from "@best/contracts";
import { WorkspaceApiContext } from "../../api";
import { answerBlocks } from "../_lib/activity-groups";
import type { ChatViewProps } from "../_lib/chat-view";
import { activityDetails } from "./activity-details";
import { CloudSubagents } from "./cloud-subagents";
import { ContextUsageStats } from "./context-usage";
import { SummaryFiles } from "./file-library/summary-files";
import { ToolSources } from "./file-library/tool-sources";
import inspector from "./inspector.module.css";
import styles from "./file-library/summary-files.module.css";

type Props = {
  view: "info" | "progress";
  chat: Pick<
    ChatViewProps,
    | "userId"
    | "conversationId"
    | "currentTitle"
    | "messages"
    | "model"
    | "sending"
    | "queue"
    | "loadingMessages"
    | "inspectorUnavailable"
    | "usage"
    | "confirmation"
    | "attachments"
    | "onAttachmentsChange"
    | "sendDisabled"
    | "tools"
  > &
    Partial<
      Pick<
        ChatViewProps,
        "hasOlderMessages" | "loadingOlderMessages" | "onOlderMessages"
      >
    >;
};

const states = {
  generating: "正在生成回答",
  completed: "回答已完成",
  stopped: "生成已停止",
  failed: "生成失败",
};
const date = new Intl.DateTimeFormat("zh-CN", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function Progress({
  answer,
  chat,
}: {
  answer?: ChatMessage;
  chat: Props["chat"];
}) {
  const status = answer?.status;
  const Icon =
    status === "completed"
      ? CircleCheck
      : status === "failed"
        ? CircleAlert
        : status === "stopped"
          ? CircleStop
          : CircleDashed;
  const queued = chat.queue?.items.length ?? 0;
  // Reuse the transcript's projection, including its live approval binding.
  // Only render public labels. Tool arguments, results and reply text stay out.
  const steps = answer
    ? answerBlocks(answer, chat.confirmation, true)
        .flatMap((block) => (block.type === "activity-group" ? block.steps : []))
    : [];
  return (
    <>
      <h3>
        {chat.sending || status === "generating" ? "当前执行" : "最近一次执行"}
      </h3>
      <p className={inspector.status} role="status" data-state={status}>
        <Icon size={16} aria-hidden />
        {status
          ? states[status]
          : chat.sending
            ? "正在发送消息"
            : "暂无执行记录"}
      </p>
      {!!steps.length && (
        <ol className={inspector.steps} aria-label="执行步骤">
          {steps.map(({ id, label, activity }) => {
            const { duration, error } = activityDetails(activity);
            return (
              <li key={id} data-state={activity.status}>
                <bdi>{label}</bdi>
                {(duration || error) && (
                  <small>{[duration, error].filter(Boolean).join(" · ")}</small>
                )}
              </li>
            );
          })}
        </ol>
      )}
      {queued > 0 && <p className={inspector.note}>{queued} 条消息等待发送</p>}
    </>
  );
}

export const CloudInspectorBlocked = createContext(false);
const noSubscription = () => () => {};

export function CloudInspector({ chat, view }: Props) {
  const blockedForPrivacy = useContext(CloudInspectorBlocked);
  const api = useContext(WorkspaceApiContext);
  const readUser = () => api?.auth.getSnapshot().user?.id;
  const userId = useSyncExternalStore(
    api?.auth.subscribe ?? noSubscription,
    readUser,
    readUser,
  );
  if (blockedForPrivacy || (api && String(userId) !== chat.userId)) {
    return (
      <section
        role="tabpanel"
        aria-label={view === "info" ? "摘要" : "执行进度"}
        className={inspector.body}
      >
        <p className={inspector.note}>当前无法查看会话详情。</p>
      </section>
    );
  }
  const {
    conversationId,
    messages,
    model,
    sending,
    usage,
    attachments,
    onAttachmentsChange,
    sendDisabled,
    tools,
  } = chat;
  const last = messages.at(-1);
  const answer =
    last?.role === "assistant" && (!sending || last.status === "generating")
      ? last
      : undefined;
  const selected =
    model?.kind === "select" && !model.revoked ? model.selected : undefined;
  const used =
    model?.kind === "select" &&
    model.options.find((item) => item.id === answer?.modelId);
  const loading = chat.loadingMessages || model?.kind === "loading";
  const unavailable =
    !model ||
    chat.inspectorUnavailable ||
    (conversationId &&
      (!selected || !!answer?.redacted || (!!answer?.modelId && !used))) ||
    messages.some((item) => item.conversationId !== conversationId);
  const blocked =
    sending ||
    !!chat.queue?.items.length ||
    !!tools?.plugin ||
    !!tools?.selected.length ||
    !!tools?.pluginExpired ||
    !!chat.confirmation ||
    !!sendDisabled;
  const canAdd = !!api && !!onAttachmentsChange && !blocked;
  const modelNames = new Map(
    model?.kind === "select" && !model.revoked
      ? model.options.map((item) => [item.id, item.name])
      : [],
  );
  const validModelIds = [...modelNames.keys()];
  // Only a new latest message or a status change (e.g. generation finishing)
  // refreshes the summary; text/token streaming keeps the same key.
  const refreshKey =
    last && last.role === "assistant"
      ? `${last.id}:${last.status === "generating" ? "pending" : "done"}`
      : "";

  return (
    <section
      key={JSON.stringify([chat.userId, conversationId, view])}
      role="tabpanel"
      aria-label={view === "info" ? "摘要" : "执行进度"}
      className={inspector.body}
    >
      {loading ? (
        <p role="status">正在读取会话…</p>
      ) : unavailable ? (
        <p className={inspector.note}>当前无法查看会话详情。</p>
      ) : view === "progress" ? (
        <Progress chat={chat} answer={answer} />
      ) : (
        <>
          {model?.kind === "select" &&
            !model.revoked &&
            conversationId && (
              <CloudSubagents
                messages={messages}
                conversationId={conversationId}
                validModelIds={validModelIds}
                modelNames={modelNames}
                partial={!!chat.hasOlderMessages}
              />
            )}
          {api && conversationId && (
            <SummaryFiles
              conversationId={conversationId}
              refreshKey={refreshKey}
              attachments={attachments}
              onAttachmentsChange={canAdd ? onAttachmentsChange : undefined}
              toolSources={<ToolSources chat={chat} />}
            />
          )}
          <div className={styles.heading}>
            <h3 className={styles.label}>
              <bdi>
                {conversationId ? chat.currentTitle || "当前会话" : "新对话"}
              </bdi>
            </h3>
            <span className={inspector.engine}>
              <Cloud size={15} aria-hidden />
              Best Cloud
            </span>
          </div>
          <dl className={`${inspector.facts} ${styles.details}`}>
            {used && (
              <>
                <dt>
                  {answer?.status === "generating" ? "本轮模型" : "上轮模型"}
                </dt>
                <dd>{used.name}</dd>
              </>
            )}
            {(!used || used.id !== selected?.id) && (
              <>
                <dt>下一轮模型</dt>
                <dd>{selected?.name ?? "未选择"}</dd>
              </>
            )}
            {!!messages.length && (
              <>
                <dt>已加载消息</dt>
                <dd>{messages.length} 条</dd>
              </>
            )}
            {last && (
              <>
                <dt>最近消息</dt>
                <dd>
                  <time dateTime={last.updatedAt}>
                    {date.format(new Date(last.updatedAt))}
                  </time>
                </dd>
              </>
            )}
            {answer?.skill && (
              <>
                <dt>本轮技能</dt>
                <dd>
                  <bdi>{answer.skill.name}</bdi>
                </dd>
              </>
            )}
          </dl>
          {answer && usage && (
            <section className={styles.usage}>
              <ContextUsageStats usage={usage} managed />
            </section>
          )}
        </>
      )}
    </section>
  );
}
