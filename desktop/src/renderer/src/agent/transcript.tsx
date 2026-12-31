/// <reference types="vite/client" />
import {
  Fragment,
  memo,
  type ComponentProps,
  use,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@best/ui/button";
import { ContextMenu } from "@best/ui/menu";
import {
  ArrowRightLeft,
  ArrowUpRight,
  BookOpenText,
  Copy,
  GitFork,
  MessageCircleQuestion,
  Quote,
  ShieldQuestion,
} from "lucide-react";
import { display as visible } from "../review/review";
import { ActivityGroup, CompactionTurn } from "./activity";
import { TurnChangeCard } from "./turn-change-card";
import { SkillUses } from "./chat-skills";
import { isCommand, transcriptBlocks, type ExecutionStep } from "./activity-groups";
import { useStreamReveal } from "./use-stream-reveal";
import step from "./activity.module.css";
import { localAttachmentNameSchema, type ContextBadge } from "@best/contracts";
import { getLocalAgent, type LocalTask } from "@best/desktop-sdk";
import {
  ChatAnswer,
  ChatAttachments,
  ChatQuestion,
  ChatReplyMeta,
  CopyReply,
  CopyTextContext,
  ReplyProgress,
} from "@best/workspace";
import { ExecutionImageGallery } from "@best/workspace/execution-images";
import { effortLabel } from "./model-picker/effort-levels";
import { TaskImages } from "../workbench/task-images";
import { GeneratedImages } from "./generated-images";
import { SubagentActivity } from "@best/workspace/subagents";
import { timelineReplies, type TimelineReply } from "./subagents";
import { Preview } from "./visualization";
import { MessageNotice, MessageParts } from "@best/workspace/message-parts";
import { hasTaskAnswer, taskMessages } from "../../../shared/task-parts";
import { localAnswerText } from "./part-text";
import type { ReviewTarget } from "../review";
import { AgentIcon } from "./management/agent-icon";
import { LiveApproval } from "./task-approval";
import type { Action } from "./client";
import { GuideContext } from "../workbench/guide-context";
import styles from "./panel.module.css";

export const statusLabels = {
  queued: "排队中",
  scheduled: "已预约",
  running: "执行中",
  waiting: "等待确认",
  completed: "已完成",
  cancelled: "已停止",
  failed: "失败",
  interrupted: "已中断",
} satisfies Record<LocalTask["status"], string>;

const statusTones = {
  queued: "muted",
  scheduled: "active",
  running: "active",
  waiting: "warning",
  completed: "muted",
  cancelled: "muted",
  failed: "danger",
  interrupted: "danger",
} satisfies Record<LocalTask["status"], ComponentProps<typeof ChatReplyMeta>["tone"]>;

export function taskStatusLabel(task: LocalTask) {
  if (task.status === "running") {
    const phase = task.events.findLast((e) => e.activity?.action === "background")?.activity?.state;
    if (phase === "pending") return "等待后台回复";
    if (phase === "running") return "正在接收后台回复";
  }
  return statusLabels[task.status];
}

type Controls = {
  disabled: boolean;
  send(command: Action): void;
};

function previewPath(path: string) {
  return (
    path.length <= 1024 &&
    path
      .split("/")
      .every((part) => localAttachmentNameSchema.safeParse(part).success)
  );
}

// prepareInput stores only display badges. A selection's line range has an
// unambiguous delimiter; a large-file suffix can also be part of a real name.
function referencedFile({ kind, label }: ContextBadge) {
  if (kind === "file" && !label.endsWith("（仅路径）") && previewPath(label))
    return label;
  if (kind !== "selection") return;
  const match = /^([^:]+):([1-9]\d{0,15})-([1-9]\d{0,15})$/.exec(label);
  if (match && Number(match[2]) <= Number(match[3]) && previewPath(match[1]))
    return match[1];
}

const forkLabel = "从此处创建分支";

function ReplyMenu({
  children,
  answer,
  disabled,
  handoff,
  fork,
}: {
  children: ReactNode;
  answer: string;
  disabled: boolean;
  handoff?(answer: string): void;
  fork?(): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<"keyboard" | "pointer" | null>(null);
  const [selection, setSelection] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);
  const copyText = useContext(CopyTextContext);

  function show(source: "keyboard" | "pointer") {
    // Opening the menu moves focus, so capture only this answer's selection first.
    const range = window.getSelection();
    setSelection(
      range &&
        trigger.current?.contains(range.anchorNode) &&
        trigger.current.contains(range.focusNode)
        ? range.toString()
        : "",
    );
    setCopyFailed(false);
    setOpen(source);
  }

  async function copy() {
    try {
      await copyText(selection || answer);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <div ref={host}>
      <ContextMenu.Root
        open={!!open}
        onOpenChange={(next) => (next ? show("pointer") : setOpen(null))}
      >
        <ContextMenu.Trigger
          ref={trigger}
          role="group"
          tabIndex={0}
          aria-label="回复操作"
          aria-haspopup="menu"
          aria-keyshortcuts="Shift+F10 ContextMenu"
          onKeyDown={(event) => {
            if (
              event.key !== "ContextMenu" &&
              !(event.key === "F10" && event.shiftKey)
            )
              return;
            // A nested control owns this key; don't open the reply menu over
            // the link menu that already handled it.
            if (
              event.target instanceof Element &&
              event.target.closest('[data-chat-link="web"]')
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            show("keyboard");
          }}
        >
          {children}
        </ContextMenu.Trigger>
        <ContextMenu.Portal container={host}>
          <ContextMenu.Positioner
            anchor={open === "keyboard" ? trigger : undefined}
            className={step.menuPosition}
          >
            <ContextMenu.Popup className={step.replyMenu} aria-label="回复操作">
              <ContextMenu.Item data-best-copy-text="" onClick={copy}>
                <Copy aria-hidden />
                {selection ? "复制选中文本" : "复制回复"}
              </ContextMenu.Item>
              {handoff && (
                <ContextMenu.Item
                  disabled={disabled}
                  onClick={() => handoff(answer)}
                >
                  <ArrowRightLeft aria-hidden />
                  交给其他 Agent
                </ContextMenu.Item>
              )}
              {fork && (
                <ContextMenu.Item disabled={disabled} onClick={fork}>
                  <GitFork aria-hidden />
                  {forkLabel}
                </ContextMenu.Item>
              )}
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      {copyFailed && <small role="status">复制失败，请手动选择并复制</small>}
    </div>
  );
}

function GuideCards({
  task,
  authorized,
}: {
  task: LocalTask;
  authorized: boolean;
}) {
  const open = useContext(GuideContext);
  const guides = task.guideSummaries;
  if (
    !open ||
    !authorized ||
    task.status !== "completed" ||
    task.compact ||
    !guides?.length
  )
    return null;
  const total = new Set(task.changes.map((change) => change.path)).size;
  return (
    <div className={styles.guides}>
      {guides.map((guide) => {
        const partial = guide.automatic && total > guide.files;
        const scope = partial
          ? `本轮 ${total} 个文件 · 精选 ${guide.files} 个`
          : `${guide.steps} 步 · ${guide.files} 个文件`;
        const title = visible(guide.automatic
          ? guide.title.replace(/^本轮变更 · (.+) 等 \d+ 个文件$/, "$1")
          : guide.title);
        return (
          <Button variant="outline" size="sm"
            key={guide.id}
            type="button"
            className={styles.guide}
            aria-label={"打开代码导读 " + title + "，" + scope}
            onClick={() => open(task, guide)}
          >
            <BookOpenText aria-hidden />
            {guide.automatic && <span>自动导读</span>}
            <bdi title={title} className={styles.guideTitle}>
              {title}
            </bdi>
            <small title={partial ? "自动导读最多选取 3 个可核实的变更文件。使用 /guide 可指定其他文件。" : undefined}>
              {scope}
            </small>
            <ArrowUpRight aria-hidden />
          </Button>
        );
      })}
    </div>
  );
}

export function hasReplyActions(task: LocalTask) {
  return !task.compact && task.status === "completed" && hasTaskAnswer(task);
}

export const TaskTurn = memo(function TaskTurn(props: Parameters<typeof MessageTurn>[0]) {
  if (props.task.compact) return <CompactionTurn task={props.task} />;
  return <MessageTurn {...props} />;
});

// Tool updates stay attached to their first occurrence, even after new text
// or a user steer. Pick one owner from visible parts across the whole turn.
function currentStep(
  replies: TimelineReply[],
  steps: ReadonlyMap<number, ExecutionStep>,
  waiting: boolean,
  showSummary: boolean,
  tailSeq?: number,
) {
  let running: ExecutionStep | undefined;
  let pending: ExecutionStep | undefined;
  let summary: ExecutionStep | undefined;
  let background: ExecutionStep | undefined;
  for (const { content, delegation } of replies) {
    for (const part of delegation ? [...delegation.before, ...content] : content) {
      const row = steps.get(part.sourceSeq ?? -1);
      if (!row || row.action === "diff") continue;
      const live = row.state === "running" || row.state === "pending";
      if (row.action === "summary") {
        if (showSummary && row.title.trim() && (live || (!row.state && row.seq === tailSeq)))
          summary = row;
      } else if (row.action === "background") {
        if (live) background = row;
      } else if (live) {
        // Desktop approvals identify the task only. With parallel tools, keep
        // the shield on the turn instead of guessing which call is blocked.
        if (waiting && (running || pending)) return;
        if (row.state === "running") running = row;
        else pending = row;
      }
    }
  }
  return running ?? pending ?? (waiting ? undefined : summary ?? background);
}

// Keep frame updates inside the live Markdown block. Replaying the whole turn
// here would also render earlier tool rows, file cards and galleries each frame.
const LiveAnswer = memo(function LiveAnswer({
  text,
  onReveal,
}: {
  text: string;
  onReveal?(): void;
}) {
  const content = useStreamReveal(text, onReveal);
  return <ChatAnswer content={content} streaming allowLinks={false} />;
});

function MessageTurn({
  task,
  latest: latestReply,
  agentName,
  modelName,
  disabled,
  busy,
  authorized,
  send,
  handoff,
  onFork,
  onQuote,
  onReference,
  onRetry,
  onPreview,
  active = true,
  onReveal,
}: Controls & {
  task: LocalTask;
  latest?: boolean;
  agentName: string;
  modelName: string;
  busy: boolean;
  authorized: boolean;
  handoff?(answer: string): void;
  onFork?(task: LocalTask): void;
  onQuote?(answer: string): void;
  onReference?(image: { dataUrl: string }): void;
  onRetry?(text: string): void;
  onPreview(target: ReviewTarget): void;
  active?: boolean;
  onReveal?(): void;
}) {
  const scheduled = task.status === "scheduled";
  const messages = useMemo(() => taskMessages(task), [task]);
  const responses = useMemo(() => task.backgroundOf ? messages : messages.slice(1), [messages, task.backgroundOf]);
  const parts = useMemo(() => responses.flatMap((message) => message.parts), [responses]);
  const replies = useMemo(
    () => timelineReplies(task, responses, authorized),
    [task, responses, authorized],
  );
  const userParts = useMemo(() => new Set(messages.slice(1)
    .filter((message) => message.role === "user")
    .flatMap((message) => message.parts.map((part) => part.id))), [messages]);
  // Tool output can be long. Resolve it by source event only for the display
  // layer; it must not leak into search, handoff, quote or copied replies.
  const steps = useMemo(() => new Map(transcriptBlocks(task).flatMap((block) =>
    block.kind === "activity" ? block.steps.map((step) => [step.seq, step] as const) : [])), [task]);
  const latestCommand = useMemo(
    () => Array.from(steps.values()).findLast(isCommand)?.seq,
    [steps],
  );
  const answer = useMemo(() => localAnswerText(task), [task]);
  const hasAnswer = hasReplyActions(task);
  const canFork =
    !!onFork &&
    hasAnswer &&
    task.agentId !== "best-local" &&
    authorized === true;
  const fork = canFork ? () => onFork(task) : undefined;
  const latest = replies.at(-1);
  const tail = latest?.delegation ? latest.content.at(-1) : parts.at(-1);
  const tailSeq = tail?.type === "reasoning" ? tail.sourceSeq : undefined;
  const running = active && task.status === "running";
  const waiting = task.status === "waiting";
  const request = waiting ? use(LiveApproval) : undefined;
  const asking = request?.taskId === task.id && !!request.questions;
  const current = running || waiting
    ? currentStep(replies, steps, waiting, authorized && !task.relocated, tailSeq)
    : undefined;
  const image = running && authorized && !current
    ? replies.findLast(reply => reply.generation?.status === "running")?.generation
    : undefined;
  const delegationOwner = running && !current && !image
    ? replies.findLast(reply => reply.delegation?.items.some(item =>
      item.status === "running" || item.status === "pending"))?.delegation
    : undefined;
  // Running tool steps keep the turn's waiting indicator mounted so it does not
  // blink between steps. Dedicated rows carry their own indicator instead.
  const dedicatedProgress = !!current &&
    (current.action === "summary" || current.action === "background" || current.action === "compact");
  // Do not mistake an old answer for a new delta when a later, hidden
  // lifecycle update closes a tool or a subagent.
  const streamingText = tail?.type === "markdown" && !userParts.has(tail.id) &&
    task.events.at(-1)?.kind === "answer" && task.liveOutputRate?.phase !== "waiting"
    ? tail.text : undefined;
  const load: ComponentProps<typeof GeneratedImages>["load"] = async (id, variant, signal) => {
    signal.throwIfAborted();
    const agent = getLocalAgent();
    if (!agent?.executionImage) throw new Error("图片暂时不可用");
    const image = await agent.executionImage(task.id, id, variant);
    signal.throwIfAborted();
    return image;
  };
  const action: ComponentProps<typeof GeneratedImages>["onAction"] = (imageId, action) => {
    const agent = getLocalAgent();
    if (!agent?.generatedImageAction) return Promise.reject(new Error("当前版本不支持此操作"));
    return agent.generatedImageAction({ taskId: task.id, imageId, action });
  };
  const renderers: ComponentProps<typeof MessageParts>["renderers"] = {
    markdown(part) {
      if (userParts.has(part.id)) return <ChatQuestion content={visible(part.text)} />;
      if (active && task.status === "running" && part === tail && part.sourceSeq !== undefined)
        return <LiveAnswer key={part.id} text={visible(part.text)} onReveal={onReveal} />;
      const reply = (
        <ChatAnswer
          content={visible(part.text)}
          streaming={task.status === "running"}
          allowLinks={task.status === "completed" && !task.relocated}
        />
      );
      return hasAnswer ? (
        <ReplyMenu answer={answer} disabled={disabled} handoff={handoff} fork={fork}>
          {reply}
        </ReplyMenu>
      ) : reply;
    },
    visualization(part) {
      if (!authorized || task.status !== "completed" || (task.relocated && task.partsVersion !== 1))
        return <MessageNotice>{task.status === "running" ? "正在生成交互预览…" : "无法预览"} · {visible(part.name)}</MessageNotice>;
      return <Preview taskId={task.id} index={part.index} name={visible(part.name)} />;
    },
    activity(items) {
      const rows = items.flatMap((part) => {
        const row = steps.get(part.sourceSeq ?? -1);
        return row ? [row] : [];
      });
      return rows.length ? (
        <ActivityGroup
          steps={rows}
          status={task.status}
          asking={asking}
          active={active}
          authorized={authorized && !task.relocated}
          current={current}
          latestCommand={latestCommand}
          tailSeq={tailSeq}
          compactRows={task.agentId === "kimi" || task.agentId === "codex"}
        />
      ) : null;
    },
    image(_part, items) {
      if (!active || !authorized) return null;
      return <ExecutionImageGallery
        ids={items.map((item) => item.artifactId)}
        owner={task.id}
        load={load}
      />;
    },
    file: () => task.status === "completed" && authorized && !task.relocated ? <TaskImages task={task} /> : null,
    file_changes: () => (
      <TurnChangeCard
        task={task}
        disabled={disabled}
        busy={busy}
        authorized={authorized && !task.relocated}
        onPreview={onPreview}
        onUndo={() => send({ op: "undoTurn", taskId: task.id })}
      />
    ),
    notice: (part) => <MessageNotice level={part.level}>{visible(part.text)}</MessageNotice>,
    approval: (part) => <MessageNotice>{visible(part.title)}</MessageNotice>,
  };
  return (
    <article className={styles.turn} data-turn-id={task.id} data-reply-turn="">
      {!task.backgroundOf && <div data-message-part={messages[0]?.parts[0]?.id}>
        <ChatQuestion content={visible(messages[0]?.parts.find((part) => part.type === "markdown")?.text ?? task.prompt)} />
      </div>}
      <SkillUses task={task} />
      {!!task.context?.length && (
        <ChatAttachments
          items={task.context.map((item, i) => {
            const path = authorized && !task.relocated && referencedFile(item);
            return {
              name: visible(item.label),
              partId: messages[0]?.parts[i + 1]?.id,
              disabled,
              onOpen: path ? () => onPreview({ kind: "file", path }) : undefined,
            };
          })}
        />
      )}
      <ChatReplyMeta
        agent={agentName}
        icon={<AgentIcon agent={task.agentId} size={16} />}
        model={modelName}
        status={asking
          ? <>{!current && <MessageCircleQuestion className={step.approvalIcon} size={14} aria-hidden />}等待回答</>
          : waiting && !current
            ? <><ShieldQuestion className={step.approvalIcon} size={14} aria-hidden />等待确认</>
            : taskStatusLabel(task)}
        tone={statusTones[task.status]}
      >
        {task.permission === "read-only" && <span>只读</span>}
        {task.permission === "full-access" &&
          task.events.some(
            (event) => event.activity?.action === "dispatch",
          ) && <span className={styles.fullAccess}>完全访问</span>}
        {task.effort && <span>思考 · {effortLabel(task.effort)}</span>}
        {task.fast && <span>Fast</span>}
        <time>
          {scheduled && task.scheduledAt
            ? new Date(task.scheduledAt).toLocaleString("zh-CN")
            : new Date(task.createdAt).toLocaleTimeString("zh-CN", {
                hour: "2-digit",
                minute: "2-digit",
              })}
        </time>
        {scheduled && (
          <Button
            variant="outline"
            size="xs"
            disabled={disabled}
            onClick={() => send({ op: "cancel", taskId: task.id, expectedStatus: "scheduled" })}
          >
            取消预约
          </Button>
        )}
      </ChatReplyMeta>
      {replies.map(({ id, content, files, generation, delegation }) => {
        const body = <MessageParts parts={content} renderers={renderers} />;
        return (
          <Fragment key={id}>
            {delegation && (
              <>
                <MessageParts parts={delegation.before} renderers={renderers} />
                <SubagentActivity
                  key={authorized ? "authorized" : "restricted"}
                  items={delegation.items}
                  active={active}
                  motion={delegation === delegationOwner}
                />
              </>
            )}
            {generation && active && authorized ? (
              <GeneratedImages
                {...generation}
                motion={generation.status === "running" ? generation === image : !waiting}
                taskId={task.id}
                load={load}
                onAction={getLocalAgent()?.generatedImageAction ? action : undefined}
                onReference={onReference}
                onRetry={onRetry && (() => onRetry(task.prompt))}
              >
                {body}
              </GeneratedImages>
            ) : body}
            {id === replies.at(-1)?.id && task.status === "completed" && authorized && !task.relocated &&
              !parts.some(part => part.type === "file") && <TaskImages task={task} />}
            <MessageParts parts={files} renderers={renderers} />
          </Fragment>
        );
      })}
      <GuideCards task={task} authorized={authorized && !task.relocated} />
      {task.status === "interrupted" && (
        <MessageNotice>
          任务已中断。请核对文件和命令结果，系统不会自动重试。
        </MessageNotice>
      )}
      {!task.changes.length && task.changeNotice && (
        <TurnChangeCard
          task={task}
          disabled={disabled}
          busy={busy}
          authorized={authorized && !task.relocated}
          onPreview={onPreview}
          onUndo={() => send({ op: "undoTurn", taskId: task.id })}
        />
      )}
      {task.status === "completed" && authorized && !task.relocated && replies.length === 0 &&
        <TaskImages task={task} />}
      {running && !dedicatedProgress && !image && !delegationOwner && (
        <ReplyProgress streamingText={streamingText} />
      )}
      {hasAnswer && (
        <CopyReply
          content={answer}
          latest={latestReply}
          actions={[
            fork && {
              label: forkLabel,
              icon: <GitFork aria-hidden />,
              disabled,
              onClick: fork,
            },
            onQuote && {
              label: "引用到主对话",
              icon: <Quote aria-hidden />,
              disabled,
              onClick: () => onQuote(answer),
            },
          ]}
        />
      )}
    </article>
  );
}
