/// <reference types="vite/client" />
import {
  Fragment,
  memo,
  type ComponentProps,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import {
  ArrowRightLeft,
  ArrowUpRight,
  BookOpenText,
  Copy,
  FileText,
  GitBranch,
  Quote,
} from "lucide-react";
import { display as visible } from "../review/review";
import { ActivityGroup, CompactionTurn } from "./activity";
import { TurnChangeCard } from "./turn-change-card";
import { SkillUses } from "./chat-skills";
import { isCommand, transcriptBlocks } from "./activity-groups";
import { useStreamReveal } from "./use-stream-reveal";
import step from "./activity.module.css";
import { localAttachmentNameSchema, type ContextBadge } from "@best/contracts";
import { getLocalAgent, type LocalTask } from "@best/desktop-sdk";
import {
  ChatAnswer,
  ChatQuestion,
  CopyReply,
  CopyTextContext,
} from "@best/workspace";
import { ExecutionImageGallery } from "@best/workspace/execution-images";
import { effortLabel } from "./model-picker/effort-levels";
import { TaskImages } from "../workbench/task-images";
import { GeneratedImages } from "./generated-images";
import { imageResults } from "./image-results";
import { Preview } from "./visualization";
import { MessageParts } from "@best/workspace/message-parts";
import { hasTaskAnswer, taskMessages } from "../../../shared/task-parts";
import { localAnswerText } from "./part-text";
import type { ReviewTarget } from "../review";
import { AgentIcon } from "./management/agent-icon";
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
                  <GitBranch aria-hidden />
                  从这里创建分支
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
          <button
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
          </button>
        );
      })}
    </div>
  );
}

export const TaskTurn = memo(function TaskTurn(props: Parameters<typeof MessageTurn>[0]) {
  if (props.task.compact) return <CompactionTurn task={props.task} />;
  return <MessageTurn {...props} />;
});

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
  const parts = useMemo(() => messages.slice(1).flatMap((message) => message.parts), [messages]);
  const replies = useMemo(() => imageResults(task, messages.slice(1)), [task, messages]);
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
  const hasAnswer = task.status === "completed" && hasTaskAnswer(task);
  const canFork =
    !!onFork &&
    hasAnswer &&
    task.status === "completed" &&
    task.agentId !== "best-local" &&
    !task.compact &&
    authorized === true;
  const fork = canFork ? () => onFork(task) : undefined;
  const tail = parts.at(-1);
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
          allowLinks={task.status === "completed"}
        />
      );
      return hasAnswer ? (
        <ReplyMenu answer={answer} disabled={disabled} handoff={handoff} fork={fork}>
          {reply}
        </ReplyMenu>
      ) : reply;
    },
    visualization(part) {
      if (!authorized || task.status !== "completed")
        return <p className={styles.notice}>{task.status === "running" ? "正在生成交互预览…" : "无法预览"} · {visible(part.name)}</p>;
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
          active={active}
          authorized={authorized}
          latestCommand={latestCommand}
          tailSeq={tail?.type === "reasoning" ? tail.sourceSeq : undefined}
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
    file: () => task.status === "completed" && authorized ? <TaskImages task={task} /> : null,
    file_changes: () => (
      <TurnChangeCard
        task={task}
        disabled={disabled}
        busy={busy}
        authorized={authorized}
        onPreview={onPreview}
        onUndo={() => send({ op: "undoTurn", taskId: task.id })}
      />
    ),
    notice: (part) => <p className={part.level === "error" ? styles.error : styles.notice}>{visible(part.text)}</p>,
    approval: (part) => <p className={styles.notice}>{visible(part.title)}</p>,
  };
  return (
    <article className={styles.turn} data-turn-id={task.id}>
      <div data-message-part={messages[0]?.parts[0]?.id}>
        <ChatQuestion content={visible(messages[0]?.parts.find((part) => part.type === "markdown")?.text ?? task.prompt)} />
      </div>
      <SkillUses task={task} />
      {!!task.context?.length && (
        <div className={step.references}>
          {task.context.map((item, i) => {
            const path = authorized && referencedFile(item);
            const label = visible(item.label);
            return path ? (
              <button
                key={i}
                type="button"
                data-message-part={messages[0]?.parts[i + 1]?.id}
                className={step.preview}
                disabled={disabled}
                title={"打开当前文件 " + label}
                aria-label={"预览文件 " + label}
                onClick={() => onPreview({ kind: "file", path })}
              >
                <FileText aria-hidden />
                <bdi>{label}</bdi>
              </button>
            ) : (
              <bdi key={i} data-message-part={messages[0]?.parts[i + 1]?.id} title={label}>
                {label}
              </bdi>
            );
          })}
        </div>
      )}
      <header className={styles.activity}>
        <AgentIcon agent={task.agentId} size={15} />
        <strong>{agentName}</strong>
        <bdi title={modelName} className={step.model}>
          {modelName}
        </bdi>
        <span className={styles.status} data-status={task.status} role="status">
          {statusLabels[task.status]}
        </span>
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
          <button
            type="button"
            disabled={disabled}
            onClick={() => send({ op: "cancel", taskId: task.id, expectedStatus: "scheduled" })}
          >
            取消预约
          </button>
        )}
      </header>
      {replies.map(({ id, content, files, generation }) => {
        const body = <MessageParts parts={content} renderers={renderers} />;
        return (
          <Fragment key={id}>
            {generation && active && authorized ? (
              <GeneratedImages
                {...generation}
                taskId={task.id}
                load={load}
                onAction={getLocalAgent()?.generatedImageAction ? action : undefined}
                onReference={onReference}
                onRetry={onRetry && (() => onRetry(task.prompt))}
              >
                {body}
              </GeneratedImages>
            ) : body}
            {id === replies.at(-1)?.id && task.status === "completed" && authorized &&
              !parts.some(part => part.type === "file") && <TaskImages task={task} />}
            <MessageParts parts={files} renderers={renderers} />
          </Fragment>
        );
      })}
      <GuideCards task={task} authorized={authorized} />
      {task.status === "interrupted" && (
        <p className={styles.notice}>
          任务已中断。请核对文件和命令结果，系统不会自动重试。
        </p>
      )}
      {!task.changes.length && task.changeNotice && (
        <TurnChangeCard
          task={task}
          disabled={disabled}
          busy={busy}
          authorized={authorized}
          onPreview={onPreview}
          onUndo={() => send({ op: "undoTurn", taskId: task.id })}
        />
      )}
      {task.status === "completed" && authorized && replies.length === 0 &&
        <TaskImages task={task} />}
      {hasAnswer && (
        <CopyReply
          content={answer}
          actions={[
            fork && {
              label: "从这里创建分支",
              icon: <GitBranch aria-hidden />,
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
