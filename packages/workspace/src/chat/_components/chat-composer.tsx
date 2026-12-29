import {
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import {
  CloudUpload,
  CodeXml,
  CircleStop,
  FolderOpen,
  GitPullRequest,
  SquarePen,
  Cable,
  Cpu,
  MessageSquarePlus,
  ListPlus,
  Layers,
  ListChecks,
  Mail,
  RefreshCw,
  Undo2,
  X,
} from "lucide-react";
import { usePromptSuggestion } from "../_hooks/use-prompt-suggestion";
import { usageCommand, useCloudContext } from "./cloud-context";
import { ContextUsagePopover } from "./context-usage";
import type { Command } from "./cloud-context/picker";
import { ChatInput, ChatTextArea } from "./chat-input";
import { useSkillPicker } from "../_hooks/use-skill-picker";
import type { ChatViewProps } from "../_lib/chat-view";
import { Welcome } from "./best-brand";
import { ChatModelControl } from "./chat-model";
import { SkillPicker } from "./skill-picker";
import { ChatToolPicker, SelectedTools } from "./chat-tool-picker";
import { ChatConfirmation } from "./chat-confirmation";
import {
  CloudComputerPicker,
  SelectedComputer,
} from "./cloud-computer-picker";
import type { CloudComputerDevice } from "@best/contracts";
import styles from "./chat.module.css";
import { SubscriptionChat, subscriptionIntent } from "../../_components/automation/chat-entry";

const suggestions = [
  {
    icon: ListChecks,
    title: "整理周会记录",
    prompt: "帮我把这段周会记录整理成行动清单，列出时间、行动项和负责人。\n",
  },
  {
    icon: CodeXml,
    title: "解释代码",
    prompt: "请用通俗的语言解释这段代码：\n",
  },
  {
    icon: Mail,
    title: "起草邮件",
    prompt: "帮我起草一封简短的邮件，主要内容是：",
  },
];

type ComposerProps = Pick<
  ChatViewProps,
  | "draft"
  | "messages"
  | "attachments"
  | "onAttachmentsChange"
  | "queue"
  | "turnControl"
  | "usage"
  | "draftSlot"
  | "projectFiles"
  | "onNew"
  | "tools"
  | "confirmation"
  | "userId"
  | "conversationId"
  | "skill"
  | "onSkillChange"
  | "onRecoverDraft"
  | "model"
  | "onSelectModel"
  | "onReloadModels"
  | "onDraftChange"
  | "onSend"
  | "onStop"
  | "sending"
  | "canStop"
  | "sendDisabled"
  | "loadingMessages"
  | "error"
  | "onReload"
> & {
  welcome: boolean;
  side?: boolean;
  active?: boolean;
  input: RefObject<HTMLTextAreaElement | null>;
  computer?: {
    selected?: CloudComputerDevice;
    choose(device: CloudComputerDevice): void;
    remove(): void;
  };
};

export function ChatComposer({
  messages,
  active = true,
  input,
  tools,
  confirmation,
  welcome,
  side,
  draft,
  draftSlot,
  projectFiles,
  attachments = [],
  onAttachmentsChange,
  queue,
  turnControl,
  usage,
  onNew,
  userId,
  conversationId,
  skill,
  onSkillChange,
  onRecoverDraft,
  model,
  onSelectModel,
  onReloadModels,
  onDraftChange,
  onSend,
  onStop,
  sending,
  canStop,
  sendDisabled,
  loadingMessages,
  error,
  onReload,
  computer,
}: ComposerProps) {
  const composing = useRef(false);
  const form = useRef<HTMLFormElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (confirmation) {
      if (active === document.body || form.current?.contains(active)) {
        details.current?.focus({ preventScroll: true });
        returnFocus.current = document.activeElement === details.current;
      }
    } else if (!sending && returnFocus.current) {
      returnFocus.current = false;
      if (active === document.body && document.hasFocus())
        input.current?.focus({ preventScroll: true });
    }
  }, [confirmation, input, sending]);

  const available = model?.kind === "select";
  const picker = useSkillPicker({
    input,
    form,
    userId,
    conversationId,
    draft,
    onDraftChange,
    onSkillChange,
    available,
  });
  const owner = userId + "/" + (conversationId ?? draftSlot ?? "new");
  const [toolPicker, setToolPicker] = useState<{
    owner: string;
    epoch: number;
  }>();
  if (
    toolPicker &&
    (!available ||
      !tools ||
      toolPicker.owner !== owner ||
      toolPicker.epoch !== tools.epoch)
  )
    setToolPicker(undefined);
  function openSkills() {
    picker.open("button");
  }
  function openTools() {
    if (!tools) return;
    if (picker.search) picker.close();
    setToolPicker({ owner, epoch: tools.epoch });
  }
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const selectedTools =
    !!tools?.selected?.length || !!tools?.plugin || !!tools?.pluginExpired;
  const mixed = selectedTools && !!attachments.length;
  const computerConflicts =
    !!computer?.selected && (selectedTools || !!skill);
  const computerAvailable =
    !!computer &&
    available &&
    !sending &&
    !loadingMessages &&
    !queue &&
    !confirmation;
  const subscriptionChat = useContext(SubscriptionChat);
  const commands: Command[] = [
    ...(subscriptionChat ? [{
      name:"subscribe",label:"订阅",icon:Mail,
      description:"用 AI 新建或修改订阅",
      run:()=>onDraftChange("/订阅 "),
    }]:[]),
    ...(tools
      ? [
          {
            name: "mcp",
            label: "MCP",
            description: "查看可用服务与选择本轮工具",
            icon: Cable,
            run: openTools,
          },
        ]
      : []),
    {
      name: "review",
      label: "代码审查",
      description: "检查附上的代码和变更",
      icon: GitPullRequest,
      run: () =>
        onDraftChange(
          "请审查所附代码，按严重程度列出缺陷、影响和修复建议，并注明位置。",
        ),
    },
    { ...usageCommand, run: () => usageTrigger.current?.click() },
    {
      name: "skills",
      label: "个人技能",
      description: "选择本轮启用的技能",
      icon: Layers,
      run: openSkills,
    },
    {
      name: "clear",
      label: "新建聊天",
      description: "使用空白上下文，保留原聊天",
      icon: SquarePen,
      run: onNew,
    },
    {
      name: "prompts",
      label: "快捷提问",
      description: "选择常用任务",
      icon: MessageSquarePlus,
      run: () => {},
      children: suggestions.map((item, i) => ({
        name: "prompt" + i,
        label: item.title,
        icon: item.icon,
        run: () => onDraftChange(item.prompt),
      })),
    },
    ...(model?.kind === "select" && model.options.length
      ? [
          {
            name: "model",
            label: "模型",
            description: model.selected?.name,
            icon: Cpu,
            children: model.options.map((item) => ({
              name: item.id,
              label: item.name,
              run: () => onSelectModel(item.id),
            })),
            run: () => {},
          },
        ]
      : []),
  ];
  const context = useCloudContext({
    owner,
    conversationId: conversationId ?? undefined,
    openSkills,
    openTools: tools ? openTools : undefined,
    field: input,
    draft,
    edit: onDraftChange,
    items: attachments,
    change: (next) => onAttachmentsChange?.(next),
    disabled:
      !available ||
      !onAttachmentsChange ||
      !!confirmation ||
      sending ||
      !!queue ||
      !!loadingMessages,
    commands: picker.search ? [] : commands,
  });
  const readyToQueue =
    !!queue?.canEnqueue && !context.pending && !computer?.selected;
  const canSend =
    !context.menuOpen &&
    !context.pending &&
    !mixed &&
    !picker.search &&
    !sending &&
    !canStop &&
    !sendDisabled &&
    !loadingMessages &&
    (!!draft.trim() || attachments.length > 0);

  useLayoutEffect(() => {
    const field = input.current;
    if (!field || CSS.supports("field-sizing", "content")) return;
    field.style.setProperty("height", "auto");
    field.style.setProperty("height", `${field.scrollHeight}px`);
  }, [draft, input, welcome]);

  function submit() {
    if (composing.current) return;
    if (readyToQueue) queue?.enqueue();
    else if (canSend) {
      const instruction = subscriptionIntent(draft);
      if (subscriptionChat && instruction!==null && !attachments.length && !skill && !selectedTools && !computer?.selected) {
        onDraftChange("");
        subscriptionChat(instruction);
        return;
      }
      onSend();
    }
    else return;
    input.current?.focus({ preventScroll: true });
  }

  const prediction = usePromptSuggestion({
    source: "cloud",
    userId,
    conversationId,
    message: messages.at(-1),
    active:
      active && !welcome && !loadingMessages && available && !model.revoked,
    draft,
    edit: onDraftChange,
    sending,
    blocked: !!(
      confirmation ||
      error ||
      attachments.length ||
      skill ||
      queue?.items.length ||
      picker.search ||
      context.menuOpen ||
      context.pending
    ),
  });
  function keyDown(
    event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      composing.current
    )
      return;
    if (
      event.currentTarget === input.current &&
      !picker.search &&
      context.onKeyDown(event as KeyboardEvent<HTMLTextAreaElement>)
    )
      return;
    if (
      event.currentTarget === input.current &&
      !picker.search &&
      !context.menuOpen &&
      prediction.onKeyDown(event as KeyboardEvent<HTMLTextAreaElement>)
    )
      return;
    if (event.shiftKey && event.currentTarget === input.current) return;
    if (picker.handleKey(event.key, event.repeat)) {
      event.preventDefault();
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat && event.currentTarget === input.current) submit();
    }
  }

  return (
    <div
      className={styles.dock}
      {...context.dropProps}
      data-picking={!!picker.search || context.menuOpen || !!confirmation}
    >
      <div className={styles.column}>
        {welcome && <Welcome />}
        {error && (
          <div role="alert" className={styles.alert}>
            <span>{error}</span>
            {tools?.pluginExpired && tools.choose ? (
              <button
                type="button"
                onClick={() => {
                  tools.choose?.(tools.selected);
                  input.current?.focus({ preventScroll: true });
                }}
              >
                本轮不用插件
              </button>
            ) : (
              <button onClick={onReload} disabled={loadingMessages || sending}>
                <RefreshCw aria-hidden />
                重新加载
              </button>
            )}
          </div>
        )}
        {confirmation && (
          <ChatConfirmation
            key={confirmation.preview.approvalId}
            confirmation={confirmation}
            details={details}
            onStop={onStop}
          />
        )}
        {queue && (
          <div className={styles.queue}>
            {queue.items.map((item, i) => (
              <div key={item.id}>
                <ListPlus />
                <bdi>{item.content}</bdi>
                <small className={styles.queuedModel} title={item.model.name}>
                  {item.model.name}
                </small>
                <button
                  type="button"
                  aria-label={"取消排队 " + (i + 1)}
                  onClick={() => queue.cancel(item.id)}
                >
                  <X />
                </button>
              </div>
            ))}
            <div>
              <span>回答结束后按顺序发送 · {queue.items.length}/10</span>
              <button
                type="button"
                disabled={!readyToQueue}
                onClick={queue.enqueue}
              >
                排队发送
              </button>
            </div>
          </div>
        )}
        {mixed && (
          <div role="alert" className={styles.alert}>
            附件与工具不能同时发送，请移除其中一项。
          </div>
        )}
        {computerConflicts && (
          <div role="alert" className={styles.alert}>
            操作电脑不能与插件、工具或手选技能一起发送，请移除其中一项。
          </div>
        )}
        {projectFiles && (
          <div className={styles.projectFiles}>
            <FolderOpen aria-hidden />
            <span>
              <bdi title={projectFiles.name}>{projectFiles.name}</bdi>
              {!projectFiles.enabled
                ? "本会话已关闭项目文件访问"
                : projectFiles.suspended
                  ? "本轮不访问项目文件"
                  : "云端可搜索并读取项目文件（只读）"}
            </span>
            <button
              type="button"
              aria-label={`本会话允许云端只读访问项目 ${projectFiles.name}`}
              aria-pressed={projectFiles.enabled}
              disabled={sending && !projectFiles.enabled}
              onClick={projectFiles.toggle}
            >
              {projectFiles.enabled ? "关闭" : "开启"}
            </button>
          </div>
        )}
        <form
          hidden={!!confirmation}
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
          onKeyDown={(event) => {
            if (
              picker.search &&
              !event.defaultPrevented &&
              event.key === "Escape" &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229 &&
              !composing.current
            ) {
              event.preventDefault();
              picker.close();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <ChatInput
            sending={sending && !readyToQueue}
            canSend={canSend || readyToQueue}
            canStop={canStop && !readyToQueue}
            submitLabel={readyToQueue ? "加入队列" : undefined}
            onStop={onStop}
            controls={
              <>
                {onAttachmentsChange && context.tools}
                <ContextUsagePopover
                  key={"usage:" + owner}
                  triggerRef={usageTrigger}
                  usage={usage}
                  side={side}
                  managed
                />
                <ChatModelControl
                  form={form}
                  model={model}
                  onSelectModel={onSelectModel}
                  onReloadModels={onReloadModels}
                  sending={sending}
                />
                {available && tools && (
                  <ChatToolPicker
                    {...tools}
                    open={!!toolPicker}
                    close={() => {
                      setToolPicker(undefined);
                      const field = input.current;
                      requestAnimationFrame(() => {
                        if (field === input.current)
                          field?.focus({ preventScroll: true });
                      });
                    }}
                  />
                )}
                {computerAvailable && computer && (
                  <CloudComputerPicker
                    key={`${owner}:${!computerConflicts}:${sending || !!confirmation}`}
                    owner={owner}
                    available={!computerConflicts}
                    busy={sending || !!confirmation}
                    selected={computer.selected}
                    onSelect={(device) => {
                      computer.choose(device);
                      input.current?.focus({ preventScroll: true });
                    }}
                  />
                )}
                {canStop && readyToQueue && (
                  <button
                    type="button"
                    aria-label="停止生成"
                    onClick={onStop}
                    className={styles.skills}
                  >
                    停止
                  </button>
                )}
                {turnControl && (
                  <button
                    type="button"
                    aria-label={
                      turnControl.action === "background"
                        ? "转入后台运行"
                        : "停止后台任务"
                    }
                    title={
                      turnControl.action === "background"
                        ? "转入后台运行，服务重启后从已保存进度继续"
                        : "停止后台任务"
                    }
                    className={styles.skills}
                    disabled={turnControl.pending}
                    onClick={turnControl.run}
                  >
                    {turnControl.action === "background" ? (
                      <CloudUpload aria-hidden />
                    ) : (
                      <CircleStop aria-hidden />
                    )}
                  </button>
                )}
              </>
            }
          >
            {onAttachmentsChange && context.beforeInput}
            {tools && <SelectedTools {...tools} />}
            {computer?.selected && !sending && (
              <SelectedComputer
                device={computer.selected}
                onRemove={computer.remove}
              />
            )}
            {skill && (
              <button
                type="button"
                className={styles.skillTag}
                aria-label={`移除技能：${skill.name}`}
                title={skill.name}
                onClick={() => {
                  onSkillChange(null);
                  picker.close();
                }}
              >
                <Layers aria-hidden />
                <bdi>{skill.name}</bdi>
                <X aria-hidden />
              </button>
            )}
            {onRecoverDraft && !picker.search && (
              <button
                type="button"
                className={styles.skillTag}
                onClick={() => {
                  onRecoverDraft();
                  input.current?.focus();
                }}
              >
                <Undo2 aria-hidden />
                恢复上次输入
              </button>
            )}
            <ChatTextArea
              {...context.textareaProps}
              ref={input}
              rows={1}
              value={draft}
              autoComplete="off"
              aria-label="消息内容"
              aria-controls={
                picker.slash
                  ? picker.listId
                  : context.textareaProps["aria-controls"]
              }
              aria-activedescendant={
                picker.slash && picker.highlighted
                  ? picker.listId + picker.highlighted.id
                  : context.textareaProps["aria-activedescendant"]
              }
              readOnly={model?.kind === "empty"}
              {...prediction.attributes}
              placeholder={
                prediction.text ??
                (model?.kind === "empty"
                  ? "暂无可用模型"
                  : welcome
                    ? "描述任务，@ 引用文件，/ 查看命令"
                    : queue
                      ? "输入文字，按 Enter 排队发送"
                      : "继续提问，/ 查看命令")
              }
              enterKeyHint="enter"
              onChange={(event) => {
                const value = event.target.value;
                if (picker.search)
                  picker.edit(
                    value,
                    (event.nativeEvent as InputEvent).inputType ?? "",
                  );
                else if (
                  /^\/[^/\s]+$/u.test(value) &&
                  !commands.some((c) =>
                    (c.name + c.label)
                      .toLowerCase()
                      .includes(value.slice(1).toLowerCase()),
                  ) &&
                  event.nativeEvent.isTrusted &&
                  (event.nativeEvent as InputEvent).inputType ===
                    "insertText" &&
                  draft.startsWith("/")
                ) {
                  onDraftChange(value);
                  picker.open("slash", value.slice(1));
                } else onDraftChange(value);
              }}
              onFocus={(event) => {
                context.textareaProps.onFocus(event);
                if (picker.search?.mode === "button") picker.close();
              }}
              onKeyDown={keyDown}
            />
            {picker.search && (
              <SkillPicker picker={picker} onKeyDown={keyDown} />
            )}
          </ChatInput>
        </form>
        {welcome && (
          <div className={styles.ideas} role="group" aria-label="示例问题">
            {suggestions.map(({ icon: Icon, title, prompt }) => (
              <button
                type="button"
                key={title}
                onClick={() => {
                  const field = input.current;
                  onDraftChange(prompt + draft);
                  field?.focus();
                  requestAnimationFrame(() =>
                    field?.setSelectionRange(prompt.length, prompt.length),
                  );
                }}
                disabled={sending}
              >
                <Icon aria-hidden />
                {title}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
