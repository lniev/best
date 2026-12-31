/// <reference types="vite/client" />
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { BookOpen, MessageCircle, SquareTerminal } from "lucide-react";
import { IconButton } from "@best/ui/button";
import {
  canStart,
  defaultChat,
  agentLabel,
  modelLabel,
} from "../agent/engine-options";
import { useDraftSkills } from "../agent/chat-skills";
import { ChatModelPicker, useModelLabels } from "../agent/chat-model-picker";
import { contextControls } from "../agent/context-usage";
import { CodexThreadNotice, useCodexThread } from "../agent/codex-thread";
import { manualGuideCommand, useAutoGuide } from "../agent/auto-guide";
import { chatTurns, QueuedMessages } from "../agent/queued-messages";
import { effectiveOptions, type ModelOptions } from "../agent/model-options";
import { getLocalAgent } from "@best/desktop-sdk";
import { useExtensionSlots } from "@best/workspace/session";
import type { LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import {
  usePromptSuggestion,
  CloudSideChat,
  AgentSkillPicker,
  ChatInput,
  ChatTextArea,
} from "@best/workspace";
// Shared intake/chips adapted from Orca (MIT, desktop/third-party/orca-LICENSE.txt)
// via @best/workspace/context.
import {
  usePicker,
  useFileIntake,
  ContextChips,
  ContextUsagePopover,
  attachmentIssue,
} from "@best/workspace/context";
import type { LocalContext, TerminalOwner } from "@best/contracts";
import type { Action, OnThreadBlocked } from "../agent/client";
import type { Open, ReviewTarget } from "../review/review";
import { FeedbackState } from "@best/workspace/feedback";
import { AgentChooser } from "@best/workspace/agent-picker";
import { AgentIcon } from "../agent/management/agent-icon";
import {
  resolveSelection,
  selectedAgentId,
  steerTarget,
  type Selection,
} from "../agent/selection";
import { hasReplyActions, TaskTurn } from "../agent/transcript";
import { useGeneratedDraft } from "../agent/use-generated-draft";
import { MessageFind } from "@best/workspace/message-parts";
import { taskMessages } from "../../../shared/task-parts";
import { LocalTurnRail } from "../agent/local-turn-rail";
import { branchHead } from "../agent/branch-state";
import { BranchHistory } from "../agent/branch-history";
import { TaskApproval } from "../agent/task-approval";
import { ComposerTools } from "../agent/composer-tools";
import {
  conversationPermissions,
  effectivePermission,
  projectPermissionBusy,
  projectPermissionsFor,
  startPermission,
  type Permission,
} from "../agent/permissions";
import { useArtifactRecovery, useFollowTurn, useStableAction } from "../agent/use-turn-actions";
import panel from "../agent/panel.module.css";
import { ComputerButton } from "../computer-use/surfaces";
import styles from "./side-chat.module.css";

type Props = {
  project: LocalProject;
  snapshot: LocalSnapshot;
  active: boolean;
  disabled: boolean;
  send(action: Action, onThreadBlocked?: OnThreadBlocked): Promise<LocalSnapshot | undefined>;
  defaultAgentId?: LocalTask["agentId"];
  initialConversationId?: string;
  draftId?: string;
  onTitle(title: string, conversationId: string): void;
  onNewTerminal?(owner: TerminalOwner): void;
  onCloudCreated?(conversationId: string, projectId: string): void;
  cloudProjects?: ReadonlyMap<string, string>;
  onPreview: Open;
  onQuote(text: string): void;
  onFork?(task: LocalTask): void;
  onOpenConversation?(id: string): void;
  onComputer?(): void;
  currentConversationId?: string;
};

export function SideChat(props: Props) {
  const { project, snapshot } = props;
  return (
    <Chat
      key={
        snapshot.userId +
        ":" +
        project.id +
        ":" +
        (project.authorized ? "on" : "off")
      }
      {...props}
    />
  );
}

function Chat({
  snapshot,
  project,
  active,
  disabled,
  send,
  defaultAgentId,
  initialConversationId,
  draftId,
  onTitle,
  onNewTerminal,
  onCloudCreated,
  cloudProjects,
  onPreview,
  onQuote,
  onFork,
  onOpenConversation,
  onComputer,
  currentConversationId,
}: Props) {
  const requestLogin = useExtensionSlots()?.requestLogin;
  const [cloud, setCloud] = useState<boolean | string>(false);
  const sideDraftId = draftId;
  const available = snapshot.agents.filter(canStart);
  const initialAgentId =
    available.find((item) => item.id === defaultAgentId)?.id ??
    available.find((item) => item.id === defaultChat(snapshot))?.id ??
    available[0]?.id;
  const initialTask = initialConversationId
    ? branchHead(snapshot, initialConversationId)
    : undefined;

  const [selection, select] = useState<Selection>(() => {
    if (initialTask) {
      const conversationId = initialTask.conversationId;
      return {
        projectId: project.id,
        conversationId,
        agentId: selectedAgentId(snapshot, conversationId),
      };
    }
    return {
      projectId: project.id,
      agentId: initialAgentId,
    };
  });
  const [draft, edit] = useState("");
  const [override, setPermission] = useState<Permission>();
  const [error, warn] = useState("");
  const [choices, configure] = useState<ModelOptions>();
  const [skillOwner, setSkillOwner] = useState<string>();
  const posting = useRef(false);
  const switching = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const field = useRef<HTMLTextAreaElement>(null);
  const focusComposer = useStableAction(() => field.current?.focus());
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const showUsage = useStableAction(() => usageTrigger.current?.click());
  const labels = useModelLabels();
  const resolved = resolveSelection(snapshot, selection, labels);
  const scope = snapshot.userId + ":" + project.id;
  const {
    agent,
    agentId,
    retired,
    model,
    models,
    first,
    agentTurns,
    approval,
    pending,
    running: current,
    projectBusy,
    queueable,
    queued,
    unavailable,
    historyOnly,
  } = resolved;
  const turns = chatTurns(resolved.turns);
  const latestReply = turns.findLast(hasReplyActions);
  const authorized =
    project.authorized &&
    snapshot.projects.some((p) => p.id === project.id && p.authorized);
  const blocked = disabled || !active || !authorized || historyOnly;
  const codexThread = useCodexThread(
    getLocalAgent(), snapshot.userId, resolved, active && authorized && !cloud, field, send,
  );
  useArtifactRecovery(turns, active && authorized);
  if (selection.projectId !== project.id)
    select((prev) => ({ ...prev, projectId: project.id }));
  else if (resolved.pinnedDraft) select(resolved.pinnedDraft);
  const imageAgent =
    agent?.id === "kimi" || agent?.id === "claude" || agent?.id === "codex";
  const images =
    imageAgent && (!model || !("images" in model) || model.images !== false);
  // Attachment list tied to the current account/project/conversation scope.
  const [stored, store] = useState<{
    items: LocalContext[];
    owner: string;
  }>(() => ({ items: [], owner: scope }));
  const owner = scope + ":" + (first?.conversationId ?? "new");
  const contextScope = scope + ":" + (agentId ?? "");
  const att = stored.owner === scope ? stored.items : [];
  // The picker only follows the server-confirmed agent, so a switch cannot
  // deliver a late file read into the next agent's draft.
  const pickerKey = owner + ":" + (agent?.id ?? "");
  // Temporary state is isolated per effective agent; the cleanup below runs
  // only after the server applied the switch.
  const switchKey = contextScope;
  const [contextOwner, setContextOwner] = useState(switchKey);
  if (contextOwner !== switchKey) {
    setContextOwner(switchKey);
    setPermission(undefined);
    configure(undefined);
    setSkillOwner(undefined);
    store({ owner: scope, items: [] });
  }
  const {
    pending: reading,
    pickFiles,
    dropProps,
    onPaste,
    beforeInput,
    warn: intakeWarn,
  } = useFileIntake({
    owner: pickerKey,
    projectId: project.id,
    images,
    disabled: blocked,
    items: att,
    field,
    append: (added) => {
      store((prev) => {
        const base = prev.owner === scope ? prev.items : [];
        return { owner: scope, items: [...base, ...added] };
      });
      warn("");
    },
  });
  function updateItems(next: LocalContext[]) {
    store({ owner: scope, items: next });
    warn("");
    intakeWarn("");
  }
  const previousAuthorized = useRef(authorized);
  useEffect(() => {
    if (previousAuthorized.current === authorized) return;
    previousAuthorized.current = authorized;
    setPermission(undefined);
    configure(undefined);
  }, [authorized]);
  const agentAvailable = !!agent?.available && agent.enabled !== false;
  if (
    skillOwner !== undefined &&
    (skillOwner !== pickerKey || blocked || reading || !agentAvailable)
  )
    setSkillOwner(undefined);
  const options = effectiveOptions(model, agentTurns, choices);
  const { permission, grant } = conversationPermissions(
    agentTurns,
    snapshot.permissionGrants,
    agent?.id,
    project?.id,
    authorized && agentAvailable ? snapshot.projectFullAccess : undefined,
  );
  const mode = project.projectless ? "read-only" : effectivePermission(permission, override);
  function selectPermission(next: Permission) {
    if (blocked || !agent || agent.id === "best-local" || !agentAvailable) return;
    setPermission(next === "full-access" ? undefined : next);
    if ((permission === "full-access") !== (next === "full-access"))
      void send({
        op: "setProjectFullAccess",
        projectId: project.id,
        agentId: agent.id,
        enabled: next === "full-access",
      });
  }
  const remembered = projectPermissionsFor(
    snapshot.projectPermissions,
    project.id,
    agent?.id,
  );
  const reason = !authorized
    ? "请先重新授权项目目录。"
    : unavailable || (!model && !pending && !agent?.modelsRefreshing ? "请选择可用模型。" : undefined);
  const prompt = draft.trim();
  const mismatch = attachmentIssue(att, images);
  const skills = useDraftSkills(
    authorized && agentAvailable ? pickerKey : undefined,
    draft,
    blocked || reading || !agentAvailable,
  );
  const generatedDraft = useGeneratedDraft(
    pickerKey,
    att,
    next => { updateItems(next); field.current?.focus(); },
    text => { edit(text); field.current?.focus(); },
    blocked || reading || !!unavailable,
    images,
    !draft && !att.length && !skills.manual,
  );
  const autoGuide = useAutoGuide(getLocalAgent(), snapshot.userId, project.projectless ? undefined : resolved.project);
  const contextUsage = contextControls(resolved, {
    permission: mode,
    disabled: blocked || reading,
    threadReason: codexThread.reason,
    authorized,
    side: true,
    show: showUsage,
    send: codexThread.sendTurn,
  });
  const picker = usePicker(
    {
      owner: pickerKey,
      field,
      draft,
      edit,
      disabled: blocked || reading || !agentAvailable,
      commands: [
        ...contextUsage.commands,
        ...(!unavailable && !project.projectless ? [manualGuideCommand(edit, focusComposer)] : []),
        ...autoGuide.commands,
        {
          name: "skills",
          label: "选择技能",
          description: "搜索本机技能或个人技能",
          icon: BookOpen,
          run: () => setSkillOwner(pickerKey),
        },
      ],
      skills: skills.slash,
    },
    project.id,
    () => false,
  );
  const prediction = usePromptSuggestion({
    source: "local",
    userId: String(snapshot.userId),
    task: turns.at(-1),
    reader: getLocalAgent()?.promptSuggestion,
    agentId: agent?.id,
    active: active && authorized && !historyOnly && !unavailable && !codexThread.occupied,
    draft,
    edit,
    blocked: !!(
      att.length ||
      reading ||
      skills.manual ||
      skillOwner ||
      approval
    ),
  });
  const steerId = steerTarget(current, {
    agentId: agent?.id,
    modelId: model?.id,
    permission: mode,
    ...options,
    prompt,
    hasContext: !!att.length || !!skills.manual,
  });
  const contextAction = (contextUsage.matches(draft) || autoGuide.matches(draft)) && !reading;
  const canSend =
    !blocked &&
    !!model &&
    (!!steerId || (queueable ? queued.length < 10 : !pending)) &&
    !reason &&
    !reading &&
    !mismatch &&
    !skills.blocked &&
    (!!prompt || att.length > 0 || !!skills.manual);
  const title = first?.prompt;
  const conversationId = first?.conversationId;
  const ownerConversationId =
    first?.conversationId ?? selection.conversationId ?? initialConversationId;
  const rename = useEffectEvent(onTitle);
  useEffect(() => {
    if (title && conversationId)
      rename(
        Array.from(title.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "))
          .slice(0, 32)
          .join(""),
        conversationId,
      );
  }, [title, conversationId]);
  // Stable across renders so memoized TaskTurn rows keep their identity; the
  // latest closure lives in a ref (never stale send/approval state).
  const stableSend = useStableAction((action: Action) => void send(action));
  const stablePreview = useStableAction((target: ReviewTarget) =>
    onPreview(target),
  );
  const stableQuote = useStableAction((text: string) => onQuote(text));
  const reveal = useFollowTurn({
    scroll,
    follow,
    active,
    key: conversationId,
    lastId: turns.at(-1)?.id,
    side: true,
  });

  async function chooseAgent(targetId: LocalTask["agentId"], modelId?: string) {
    if (
      disabled ||
      !active ||
      !authorized ||
      retired ||
      reading ||
      switching.current
    )
      return;
    const target = available.find((item) => item.id === targetId);
    if (!target || targetId === "best-local") return;
    if (first && targetId !== agent?.id) {
      const conversationId = first.conversationId;
      const matches = (source: LocalSnapshot) =>
        selectedAgentId(source, conversationId) === targetId;
      if (!matches(snapshot)) {
        switching.current = true;
        try {
          const result = await send({
            op: "selectAgent",
            conversationId,
            agentId: targetId,
          });
          // A late or stale reply can never authorize the switch against the
          // snapshot the user is actually looking at.
          if (result?.userId !== snapshot.userId || !matches(result)) {
            warn("无法切换 Agent，请核对项目历史。");
            return;
          }
        } finally {
          switching.current = false;
        }
      }
    }
    // One selection for both existing and new conversations keeps the chosen
    // model with the new agent; without an explicit choice nothing overrides
    // the current model.
    select({
      projectId: project.id,
      ...(first && { conversationId: first.conversationId }),
      agentId: targetId,
      ...(modelId && { modelId }),
    });
    warn("");
  }

  async function submit() {
    if (posting.current || blocked || reading || codexThread.occupied) return;
    if (autoGuide.submit(draft, edit) || contextUsage.submit(draft, edit) || !canSend || !agent || !model) return;
    posting.current = true;
    warn("");
    const sent = att;
    const taskId = crypto.randomUUID();
    setSkillOwner(undefined);
    try {
      if (steerId) {
        const result = await send({
          op: "steer",
          taskId: steerId,
          requestId: taskId,
          prompt,
        });
        if (result?.userId !== snapshot.userId) {
          warn("无法确认补充指令是否送达，请先核对会话。");
          return;
        }
        follow.current = true;
        skills.reset();
        edit((text) => (text === draft ? "" : text));
        return;
      }
      let refused = false;
      const draftTerminal =
        !first &&
        !initialConversationId &&
        !project.projectless &&
        sideDraftId
          ? { terminalDraftId: sideDraftId }
          : {};
      const result = await codexThread.sendTurn({
        op: "start",
        ...(prediction.requestNative && { promptSuggestion: true as const }),
        side: true,
        taskId,
        projectId: project.id,
        agentId: agent.id,
        modelId: model.id,
        ...startPermission(mode),
        ...options,
        ...skills.fields,
        ...(queueable && { queue: true }),
        prompt:
          prompt ||
          (skills.manual
            ? "请按所选技能处理本轮任务。"
            : "请分析本次附加的上下文。"),
        ...(sent.length && { context: sent }),
        ...(first && { conversationId: first.conversationId }),
        ...draftTerminal,
      }, () => { refused = true; });
      if (refused) return;
      // A side request never updates the primary activeConversationId.
      const started =
        result?.userId === snapshot.userId &&
        result.tasks.find(
          (task) =>
            task.id === taskId &&
            task.projectId === project.id &&
            task.agentId === agent.id,
        );
      if (!started) {
        warn("无法确认发送结果，请先核对项目历史。");
        return;
      }
      skills.reset();
      follow.current = true;
      setPermission(undefined);
      configure(undefined);
      // A completed turn replaces any earlier draft model override.
      select((prev) =>
        prev.conversationId === started.conversationId
          ? prev.modelId === undefined
            ? prev
            : { ...prev, modelId: undefined }
          : {
              projectId: project.id,
              agentId: agent.id,
              conversationId: started.conversationId,
            },
      );
      store((prev) =>
        prev.owner === scope &&
        prev.items.length === sent.length &&
        prev.items.every((item, i) => item === sent[i])
          ? { ...prev, items: [] }
          : prev,
      );
      edit((text) => (text === draft ? "" : text));
    } finally {
      posting.current = false;
    }
  }

  if (cloud && !requestLogin) {
    const request = getLocalAgent()?.projectFiles;
    // Moving a conversation out of this pane's project revokes its file input.
    const belongsHere = cloud === true || cloudProjects?.get(cloud) === project.id;
    return (
      <CloudSideChat
        active={active}
        projectFiles={active && belongsHere && request && project.authorized ? {
          projectId: project.id,
          name: project.alias || project.name,
          request,
        } : undefined}
        back={() => setCloud(false)}
        onCreated={(id) => {
          setCloud(id);
          onCloudCreated?.(id, project.id);
        }}
      />
    );
  }
  return (
    <section
      hidden={!active}
      data-model-pane=""
      aria-label="侧边聊天"
      className={panel.panel + " " + styles.chat}
    >
      <header className={styles.header}>
        {first && agent ? (
          <>
            <AgentIcon agent={agent.id} size={15} />
            <strong>{agentLabel(agent.id, agent.name)}</strong>
          </>
        ) : retired ? (
          <strong>{agentLabel("best-local")}</strong>
        ) : (
          <AgentChooser
            intent="side"
            current={available.find(item => item.id === agentId)?.id}
            label={agent && agentAvailable ? agentLabel(agent.id, agent.name) : "请选择 Agent"}
            agents={[{ id: "cloud", name: "Everon Cloud" }, ...available]}
            disabled={disabled || !active || !authorized || reading}
            renderIcon={(id, size) => <AgentIcon agent={id} size={size} />}
            onChoose={id => {
              if (id === "cloud") {
                if (requestLogin) requestLogin();
                else setCloud(true);
                return;
              }
              const next = available.find(item => item.id === id);
              if (next) void chooseAgent(next.id);
            }}
          />
        )}
        <bdi>{project.alias || project.name}</bdi>
        {authorized && !project.projectless && (
          <IconButton
            type="button"
            data-density="compact"
            aria-label="新建侧边聊天终端"
            title="新建侧边聊天终端 · 此侧边聊天的 Agent 可读取最近输出"
            disabled={blocked || (!ownerConversationId && !sideDraftId)}
            onClick={() => {
              if (!onNewTerminal) return;
              if (ownerConversationId)
                onNewTerminal({
                  kind: "conversation",
                  id: ownerConversationId,
                });
              else if (sideDraftId)
                onNewTerminal({ kind: "draft", id: sideDraftId });
            }}
          >
            <SquareTerminal aria-hidden />
          </IconButton>
        )}
        {onComputer && <ComputerButton open={onComputer} side />}
      </header>
      <div className={styles.rail}>
      <div
        ref={scroll}
        className={styles.thread}
        data-slot="message-scroller-viewport"
        onScroll={({ currentTarget }) => {
          const distance =
            currentTarget.scrollHeight -
            currentTarget.scrollTop -
            currentTarget.clientHeight;
          follow.current =
            distance <= 2 || (follow.current && distance < 56);
        }}
      >
        <BranchHistory
          key={owner}
          side
          snapshot={snapshot}
          conversationId={first?.conversationId ?? initialConversationId}
          disabled={disabled || !active || !authorized}
          onOpen={(id) => onOpenConversation?.(id)}
          onSync={(id) => {
            if (disabled || !active || !authorized || pending)
              return;
            void send({ op: "syncParent", conversationId: id });
          }}
        />
        {!first && (
          <div className={styles.welcome}>
            <MessageCircle aria-hidden size={19} />
            <h3>侧边聊天</h3>
            <p>在当前项目单独提问，回答可引用到主对话草稿。</p>
          </div>
        )}
        {turns.map((task) => {
          const rowAgent = snapshot.agents.find(
            (item) => item.id === task.agentId,
          );
          const lineage = snapshot.branches?.find(
            (branch) => branch.id === task.conversationId && branch.kind === "side",
          );
          const canQuote = !lineage
            ? true
            : !!currentConversationId &&
              lineage.parentConversationId === currentConversationId;
          return (
            <TaskTurn
              key={task.id}
              {...generatedDraft}
              task={task}
              latest={task === latestReply}
              agentName={agentLabel(task.agentId, rowAgent?.name)}
              modelName={modelLabel(
                task.agentId,
                task.modelId,
                rowAgent?.models,
                labels,
              )}
              disabled={blocked}
              authorized={authorized}
              busy={projectBusy}
              active={active}
              onPreview={stablePreview}
              send={stableSend}
              onQuote={canQuote ? stableQuote : undefined}
              onReveal={reveal}
              onFork={onFork}
            />
          );
        })}
      </div>
      {turns.length > 0 && (
        <MessageFind
          key={turns[0].conversationId}
          viewport={scroll}
          active={active}
          read={() => turns.flatMap((task) => task.compact ? [] : taskMessages(task))}
          onJump={() => { follow.current = false; }}
        />
      )}
      <LocalTurnRail
        turns={turns}
        scope={JSON.stringify([
          "local",
          snapshot.userId,
          project.id,
          turns[0]?.conversationId ?? "",
        ])}
        scroll={scroll}
        onJumpStart={() => {
          follow.current = false;
        }}
        active={active}
      />
      </div>
      <form
        className={styles.composer}
        {...dropProps}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <QueuedMessages
          tasks={queued}
          disabled={blocked}
          cancel={(taskId) => void send({ op: "cancel", taskId, expectedStatus: "queued" })}
        />
        {current?.status === "waiting" && !approval && (
          <FeedbackState compact tone="info" title="此任务正在排队等待确认。" />
        )}
        {approval && current && active && authorized && (
          <TaskApproval
            task={current}
            disabled={blocked}
            send={(action) => void send(action)}
          />
        )}
        {autoGuide.notice && <p role="status">{autoGuide.notice}</p>}
        {(reason || error) && !codexThread.occupied && (
          <FeedbackState compact tone={reason ? "warning" : "error"} title={reason || error || ""} />
        )}
        {codexThread.occupied && <CodexThreadNotice state={codexThread.occupied} />}
        <ChatInput
          sending={false}
          canSend={!codexThread.occupied && (contextAction || canSend)}
          canStop={!!current && !prompt && !att.length && !skills.manual && !reading && !contextAction}
          disabled={blocked}
          onStop={() =>
            current && void send({ op: "cancel", taskId: current.id })
          }
          submitLabel={queueable && !steerId && !contextAction ? "加入队列" : "发送侧边消息"}
          controls={
            <ComposerTools
              key={pickerKey}
              side
              project={project}
              options={{ permission: mode }}
              disabled={blocked}
              reading={reading}
              agentAvailable={agentAvailable}
              attach={pickFiles}
              skills={() => setSkillOwner(pickerKey)}
              selectPermission={selectPermission}
              permissions={{
                grant,
                busy: pending || projectBusy,
                projectBusy: projectPermissionBusy(snapshot.tasks, project.id),
                clear: () => {
                  if (!grant || pending || projectBusy) return;
                  void send({ op: "clearPermissions", conversationId: grant.conversationId });
                },
                projectPermissions: remembered,
                forget: (id) => {
                  if (pending || projectBusy) return;
                  void send({ op: "forgetPermission", id });
                },
              }}
              contextUsage={
                <ContextUsagePopover {...contextUsage.popover} triggerRef={usageTrigger} />
              }
              modelPicker={
                <ChatModelPicker
                  side
                  agent={agent}
                  model={model}
                  displayName={resolved.displayName}
                  models={models}
                  disabled={blocked || reading}
                  options={options}
                  configure={configure}
                  choose={(modelId) =>
                    select({ ...selection, agentId: agent?.id, modelId })
                  }
                  chooseAgent={chooseAgent}
                />
              }
            />
          }
        >
          {picker.menu}
          {skills.bar}
          {beforeInput}
          {att.length > 0 && (
            <ContextChips
              key={owner}
              projectId={project.id}
              items={att}
              disabled={blocked}
              remove={(index) => updateItems(att.filter((_, i) => i !== index))}
            />
          )}
          <ChatTextArea
            {...picker.textareaProps}
            ref={field}
            aria-label="侧边聊天草稿"
            maxLength={8000}
            {...prediction.attributes}
            placeholder={
              prediction.text ?? (first ? "继续提问" : "补充一个问题")
            }
            value={draft}
            readOnly={!active || !authorized}
            onChange={(event) => {
              edit(event.target.value);
              warn("");
            }}
            onPaste={onPaste}
            onShortcut={event => picker.onKeyDown(event) || prediction.onKeyDown(event)}
            onSend={submit}
          />
        </ChatInput>
      </form>
      {!blocked &&
        !reading &&
        agent?.available &&
        agent.enabled !== false &&
        skillOwner === pickerKey && (
          <AgentSkillPicker
            onSelectLocal={skills.pick}
            key={pickerKey}
            agentName={agent.name}
            onClose={() => {
              setSkillOwner(undefined);
              field.current?.focus();
            }}
            onAdd={(file) => {
              if (
                blocked ||
                reading ||
                posting.current ||
                skillOwner !== pickerKey ||
                !agent?.available ||
                agent.enabled === false
              )
                return false;
              const item: LocalContext = { kind: "text", ...file };
              const next = [...att, item];
              const issue = attachmentIssue(next, images);
              if (issue) {
                warn(issue);
                return false;
              }
              updateItems(next);
              return true;
            }}
          />
        )}
    </section>
  );
}
