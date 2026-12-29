import { useWorkspaceApi } from "../../api";
import { Chat, useChat } from "@ai-sdk/react";
import {
  conversationParamsSchema,
  cloudAttachmentsSchema,
  sendMessageSchema,
  sendPluginMessageSchema,
  type AgentUsage,
  type AvailableModel,
  type ChatMessageSkill,
  type CloudAttachment,
  type CloudComputerDevice,
  type CloudReasoningEffort,
  type LoginResponse,
} from "@best/contracts";
import type { UIMessage } from "ai";
import type { WorkspaceRouter } from "../../routes";
import type { ProjectFileAccess } from "../../session";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from "react";
import { flushSync } from "react-dom";
import type { AuthSnapshot } from "@best/auth-client";
import { ApiError } from "@best/api-client";
import { createConversation } from "../_lib/chat-api";
import { createRequestGate } from "../_lib/chat-request";
import { projectFileTurn } from "../_lib/project-file-turn";
import {
  checkChatTools,
  toolSelection,
  type ChatMcpApi,
  type ChatTool,
} from "../_lib/chat-mcp";
import { chatApprovalApi } from "../_lib/chat-approval-api";
import {
  checkPluginChoice,
  pluginSelection,
  validToolChoice,
  type ChatPluginChoice,
} from "../_lib/chat-plugins";
import { watchApprovals, type Confirmation } from "../_lib/chat-approvals";
import {
  chatError,
  presentTurn,
  retryableAssistant,
  type Turn,
} from "../_lib/chat-state";
import {
  createChatTransport,
  AttachmentError,
  DuplicateMessageError,
  SkillError,
} from "../_lib/chat-transport";
import type { ChatViewProps } from "../_lib/chat-view";
import {
  attachmentPayload,
  copyAttachment,
  LIBRARY_REMOVED,
  withoutLibraryFile,
} from "../_lib/library-attachments";
import { useChatHistory } from "./use-chat-history";
import { useChatModels } from "./use-chat-models";
import { useConversationActions } from "./use-conversation-actions";
import { useProjectFilePreference } from "./use-project-file-preference";

export interface WorkspaceOptions {
  mcp?: ChatMcpApi;
  projectFiles?: ProjectFileAccess;
  user: LoginResponse["user"];
  routeId: string | null;
  router: WorkspaceRouter;
}

type LogoutStatus = "idle" | "pending" | "failed";

type Draft = { content: string; skill: ChatMessageSkill | null };
type Composer = Draft & {
  modelId?: string;
  reasoningEffort?: CloudReasoningEffort;
  recovery?: Draft;
  attachments?: CloudAttachment[];
  computer?: CloudComputerDevice;
};
const emptyDraft: Draft = { content: "", skill: null };
const emptyAttachments: CloudAttachment[] = [];

type PendingText = {
  id: string;
  content: string;
  model: AvailableModel;
  reasoningEffort?: CloudReasoningEffort;
};
type Queue = {
  session: AuthSnapshot;
  conversationId: string;
  model: AvailableModel;
  signal: AbortSignal;
  clientMessageId: string;
  items: PendingText[];
  confirmed?: string;
};

type Screen = {
  routeId: string | null;
  id: string | null;
  modelId?: string;
  phase: "idle" | "creating" | "sending" | "checking";
  turn?: Turn & {
    modelId: string;
    modelName: string;
    chat: Chat<UIMessage>;
    queuedReply?: UIMessage;
    deviceBound?: boolean;
    projectBound?: boolean;
    withdrawn: () => boolean;
  };
  error?: string;
  usage?: { assistantId: string; modelId: string; value: AgentUsage };
};

function openScreen(id: string | null): Screen {
  return { id, routeId: id, phase: "idle" };
}

type CreatedChat = { slot: string; id: string };

// The effort for a turn defaults to none and is omitted on the wire. Only
// effort values the current model directory still declares may be sent.
function supportedEffort(
  model: AvailableModel | undefined,
  effort: CloudReasoningEffort | undefined,
): CloudReasoningEffort | undefined {
  return effort &&
    effort !== "none" &&
    model?.reasoningEfforts?.includes(effort)
    ? effort
    : undefined;
}

export function useChatWorkspace({
  user,
  routeId,
  router,
  mcp,
  projectFiles,
}: WorkspaceOptions): ChatViewProps & {
  modelOptions?: AvailableModel[];
  checkingModels: boolean;
  refreshForAgent(): void;
  draftSlot: string;
  openDraft(slot: string): void;
  openSavedChat(id: string): void;
  createdChat?: CreatedChat;
  removedChat?: string;
  logoutStatus: LogoutStatus;
  onLogout: () => void;
  cancelQueue(): void;
  computer?: {
    selected?: CloudComputerDevice;
    choose(device: CloudComputerDevice): void;
    remove(): void;
  };
} {
  const services = useWorkspaceApi();
  const { api, raw, auth } = services;
  const [navigating, navigate] = useTransition();
  const [logoutStatus, setLogoutStatus] = useState<LogoutStatus>("idle");
  const loggingOut = logoutStatus === "pending";
  const [drafts, setDrafts] = useState<Record<string, Composer>>({});
  const [draftSlot, setDraftSlot] = useState("new");
  const [createdChat, setCreatedChat] = useState<CreatedChat>();
  const [removedChat, setRemovedChat] = useState<string>();
  const fileOwner = useRef<string | undefined>(undefined);
  const fileRequest = useRef<{
    key: string;
    projectId: string;
    signal: AbortSignal;
    stop(): void;
  } | undefined>(undefined);
  const [gate] = useState(createRequestGate);
  const [queue, renderQueue] = useState<Queue>();
  // The synchronous owner invalidates callbacks immediately, including a
  // double keypress before the UI has painted a new draft or route.
  const queueOwner = useRef<Queue | undefined>(undefined);
  const publishQueue = useCallback((next?: Queue) => {
    if (next === queueOwner.current) return;
    queueOwner.current = next;
    renderQueue(next);
  }, []);
  const cancelQueue = useCallback(() => publishQueue(), [publishQueue]);
  const [selected, setSelected] = useState<ChatTool[]>([]);
  const [plugin, setPlugin] = useState<ChatPluginChoice | null>();
  const chosen = useRef<ChatPluginChoice | null | undefined>(undefined);
  function remember(value: ChatPluginChoice | null | undefined) {
    chosen.current = value;
    setPlugin(value);
  }
  useLayoutEffect(() => {
    if (!plugin) return;
    const expire = () => {
      if (chosen.current === plugin) remember(null);
    };
    if (!plugin.options.current()) expire();
    else
      plugin.options.signal.addEventListener("abort", expire, { once: true });
    return () => plugin.options.signal.removeEventListener("abort", expire);
  }, [plugin]);
  const [confirmation, show] = useState<Confirmation>();
  const [toolEpoch, resetPicker] = useState(0);
  const pickerVersion = useRef(0);
  function retirePicker() {
    resetPicker(++pickerVersion.current);
  }
  const [idleChat] = useState(
    () => new Chat({ transport: createChatTransport(raw) }),
  );
  const [screen, setScreen] = useState(() => openScreen(routeId));
  const { id, turn, phase } = screen;
  const [turnPendingId, setTurnPendingId] = useState<string>();
  // One control request at a time, and only for the exact turn and session
  // the user clicked on. The id guard prevents a response arriving after a
  // conversation switch from cancelling the new screen's turn.
  const turnControl = useRef<{
    key: string;
    conversationId: string;
    assistantId: string;
    session: AuthSnapshot;
  } | undefined>(undefined);
  // Creation promotes the current screen before Next commits its new URL.
  // Any other URL change, including Back/Forward, opens a clean screen.
  if (screen.routeId !== routeId) {
    setScreen(id === routeId ? { ...screen, routeId } : openScreen(routeId));
  }

  useLayoutEffect(() => {
    gate.routeChanged(id);
    if (queueOwner.current && queueOwner.current.conversationId !== id)
      cancelQueue();
    if (
      turnControl.current &&
      (turnControl.current.conversationId !== id ||
        auth.getSnapshot() !== turnControl.current.session)
    ) {
      turnControl.current = undefined;
      setTurnPendingId(undefined);
    }
  }, [gate, id, cancelQueue, auth, user]);
  useLayoutEffect(() => {
    function stop() {
      cancelQueue();
      gate.stop();
      dropComputer();
      turnControl.current = undefined;
      setTurnPendingId(undefined);
    }
    const session = auth.getSnapshot();
    const unsubscribe = auth.subscribe(() => {
      if (auth.getSnapshot() !== session) stop();
    });
    window.addEventListener("pagehide", stop);
    window.addEventListener("offline", cancelQueue);
    return () => {
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("offline", cancelQueue);
      unsubscribe();
      queueOwner.current = undefined;
      gate.cancel();
    };
  }, [auth, cancelQueue, gate, user]);
  // A deleted library file may still sit in any unsent draft, including one
  // that is not currently open. Drop only that file id; keep text, other
  // attachments and unrelated drafts untouched, and reset no queries.
  useEffect(() => {
    function removed(event: Event) {
      if (auth.getSnapshot().user !== user) return;
      const fileId = (event as CustomEvent<unknown>).detail;
      if (typeof fileId !== "string" || !fileId) return;
      setDrafts((previous) => {
        let changed = false;
        const next: Record<string, Composer> = { ...previous };
        for (const [slot, draft] of Object.entries(previous)) {
          const attachments = withoutLibraryFile(draft.attachments, fileId);
          if (attachments === draft.attachments) continue;
          changed = true;
          const copy = { ...draft };
          if (attachments) copy.attachments = attachments;
          else delete copy.attachments;
          next[slot] = copy;
        }
        return changed ? next : previous;
      });
    }
    window.addEventListener(LIBRARY_REMOVED, removed);
    return () => window.removeEventListener(LIBRARY_REMOVED, removed);
  }, [auth, user]);

  const { messages: live } = useChat({
    chat: turn?.chat ?? idleChat,
    // Coalesce message renders only. The SDK publishes the complete snapshot
    // immediately on status/error, and the transport still checks every frame.
    throttle: 16,
    resume: false,
  });
  const sending = phase === "creating" || phase === "sending";
  const assistant = live.at(-1);
  const [located, setLocated] = useState<{ id: string; term: string; messageId: string; partId: string }>();
  const target = located?.id === id && !sending ? located : undefined;
  const history = useChatHistory(
    user.id,
    id,
    sending,
    sending && assistant?.role === "assistant" ? assistant.id : undefined,
    target?.messageId,
  );
  const { thread, unavailable } = history;
  const key = id ?? draftSlot;
  const composer = unavailable ? undefined : drafts[key];
  const models = useChatModels(
    user.id,
    id,
    composer?.modelId ?? screen.modelId ?? history.modelId,
  );
  // The next draft may change models during streaming. The active request and
  // its approvals must continue to use the model frozen at submission.
  const activeModel =
    phase === "sending" && turn
      ? models.options?.find((item) => item.id === turn.modelId)
      : models.selected;
  const revoked =
    unavailable ||
    !!thread.error ||
    !activeModel ||
    (sending &&
      history.messages.some(
        (item) =>
          item.clientMessageId === turn?.input.clientMessageId &&
          item.role === "assistant" &&
          item.redacted,
      ));

  useLayoutEffect(() => {
    if (!mcp) return;
    function reset() {
      if (chosen.current) remember(null);
      retirePicker();
      setSelected([]);
      show(undefined);
    }
    function disconnect() {
      reset();
      gate.stop();
    }
    function blur() {
      if (chosen.current) remember(null);
      retirePicker();
      show(undefined);
    }
    const session = auth.getSnapshot();
    const unsubscribe = auth.subscribe(() => {
      if (auth.getSnapshot() !== session) disconnect();
    });
    mcp.signal.addEventListener("abort", reset);
    window.addEventListener("offline", disconnect);
    window.addEventListener("blur", blur);
    window.addEventListener("pagehide", reset);
    return () => {
      unsubscribe();
      mcp.signal.removeEventListener("abort", reset);
      window.removeEventListener("offline", disconnect);
      window.removeEventListener("blur", blur);
      window.removeEventListener("pagehide", reset);
      reset();
    };
  }, [mcp, user, auth, gate]);

  const modelChanged =
    !!turn &&
    phase === "sending" &&
    (turn.modelId !== activeModel?.id || turn.modelName !== activeModel?.name);
  const access =
    projectFiles?.scope === undefined || projectFiles.scope === key
      ? projectFiles
      : undefined;
  const filePreference = useProjectFilePreference(id, draftSlot);
  const filesEnabled = filePreference.enabled;
  const fileConflict =
    !!composer?.computer || !!composer?.skill || !!selected.length ||
    plugin !== undefined || !!queue;
  const fileGrant =
    filesEnabled && !fileConflict && !revoked && !loggingOut ? access : undefined;
  useLayoutEffect(() => {
    fileOwner.current = fileGrant?.projectId;
    const running = fileRequest.current;
    if (!running) return;
    // A submitted draft becomes a real route one render before the host
    // replaces its access scope. Only that exact promotion keeps the grant.
    const promoted = createdChat?.slot === running.key && createdChat.id === id;
    const sameScope =
      !!access || (promoted && projectFiles?.scope === running.key);
    if (
      !sameScope ||
      (!promoted && running.key !== key) ||
      projectFiles?.projectId !== running.projectId ||
      !filesEnabled || revoked || modelChanged
    )
      running.stop();
  }, [access, projectFiles, filesEnabled, fileGrant, createdChat, id, key, revoked, modelChanged]);
  useLayoutEffect(() => {
    if (!mcp) return;
    if (revoked || modelChanged) gate.stop();
    return () => setSelected([]);
  }, [gate, id, mcp, activeModel?.id, activeModel?.name, revoked, modelChanged]);

  useLayoutEffect(
    () => () => {
      if (chosen.current) remember(null);
      retirePicker();
    },
    [models.selected?.id, models.selected?.name, revoked],
  );
  useLayoutEffect(
    () => () => {
      remember(undefined);
      retirePicker();
    },
    [id],
  );

  // Before the stream supplies an assistant ID, show which model is handling
  // the queued question. This placeholder is only for presentation: history,
  // approvals and background controls still require the actual SDK response.
  const reply =
    assistant?.role === "assistant" || phase !== "sending"
      ? assistant
      : turn?.queuedReply;
  const messages =
    turn && !unavailable && !turn.withdrawn()
      ? presentTurn(history.messages, turn, reply)
      : history.messages;
  const last = history.messages.at(-1);
  const activeDraft = useRef(key);
  const draftModel = useRef(models.selected?.id);
  const draftEffort = useRef<CloudReasoningEffort | undefined>(undefined);
  useLayoutEffect(() => {
    draftModel.current = models.selected?.id;
  }, [key, models.selected?.id]);
  useLayoutEffect(() => {
    draftEffort.current = composer?.reasoningEffort;
  }, [key, models.selected?.id, composer?.reasoningEffort]);
  useLayoutEffect(() => {
    activeDraft.current = key;
    return () => {
      activeDraft.current = "";
    };
  }, [key]);
  const { content: draft, skill } = composer ?? emptyDraft;
  const attachments = composer?.attachments ?? emptyAttachments;
  const computer = composer?.computer;
  const missing = id === "";
  const waiting = last?.status === "generating";
  const { deleting, onUpdateConversation, onDeleteConversation } =
    useConversationActions(
      auth,
      user,
      (target) =>
        gate.activeIn(target) || (target === id && (sending || waiting)),
      (target) => {
        setRemovedChat(target);
        setDrafts((previous) => {
          const next = { ...previous };
          delete next[target];
          return next;
        });
        if (target !== id) return;
        cancelQueue();
        gate.cancel();
        setScreen({ ...openScreen(null), routeId });
        navigate(() => router.replace("/chat", { scroll: false }));
      },
    );
  const refreshing = models.isFetching || (!!id && thread.isRefetching);
  const locked =
    !models.selected ||
    loggingOut ||
    navigating ||
    phase !== "idle" ||
    missing ||
    unavailable ||
    (!!id && deleting === id) ||
    (!!id && (!thread.data || thread.isError || waiting));
  const blocked = locked || refreshing || plugin === null;
  const displayed = messages.at(-1);
  const retryModel = models.options?.find(
    (item) => item.id === (last?.modelId ?? history.modelId),
  );
  const retryHasAttachments =
    !!last?.parentId &&
    history.messages.some(
      (row) => row.id === last.parentId && !!row.attachmentNames?.length,
    );
  const retryTarget =
    locked ||
    !retryModel ||
    retryHasAttachments ||
    queue?.confirmed ||
    computer ||
    plugin !== undefined ||
    (turn &&
      "pluginSelection" in turn.input &&
      turn.input.clientMessageId === last?.clientMessageId) ||
    mcp?.signal.aborted ||
    displayed?.id !== last?.id ||
    (displayed?.redacted && (!mcp || !last?.redacted))
      ? null
      : retryableAssistant(last);
  const retryableId = refreshing ? null : retryTarget;

  // Clear every draft's one-message computer choice. Route, identity and
  // account changes call this so no stale device reaches another destination.
  function dropComputer() {
    setDrafts((all) => {
      let changed = false;
      const next: Record<string, Composer> = { ...all };
      for (const [slot, draft] of Object.entries(all)) {
        if (!draft.computer) continue;
        changed = true;
        const copy = { ...draft };
        delete copy.computer;
        next[slot] = copy;
      }
      return changed ? next : all;
    });
  }

  // A computer selection is bound to the exact route/draft slot where it was
  // chosen. Every route or identity change drops it (and any other draft's
  // stale choice) so a late picker response can never attach to the next
  // destination or account.
  const computerOwner = useRef({ key, user: user.id });
  useLayoutEffect(() => {
    const previous = computerOwner.current;
    computerOwner.current = { key, user: user.id };
    if (previous.key === key && previous.user === user.id) return;
    dropComputer();
  }, [key, user.id]);

  function patch(changes: Partial<Screen>) {
    setScreen((previous) => ({ ...previous, ...changes }));
  }

  function editDraft(changes: Partial<Composer>) {
    if (unavailable || auth.getSnapshot().user !== user) return;
    setDrafts((previous) => ({
      ...previous,
      [key]: { ...(previous[key] ?? emptyDraft), ...changes },
    }));
  }

  const reasoningEffort =
    supportedEffort(models.selected, composer?.reasoningEffort) ?? "none";
  const selectable = models.model.kind === "select" ? models.model : undefined;
  const composerModel =
    selectable?.selected?.reasoningEfforts?.length && plugin === undefined
      ? {
          ...selectable,
          reasoningEffort,
          onReasoningEffort(value: CloudReasoningEffort) {
            const current = models.model;
            if (
              auth.getSnapshot().user !== user ||
              loggingOut ||
              navigating ||
              (phase !== "idle" && phase !== "sending") ||
              activeDraft.current !== key ||
              current.kind !== "select" ||
              draftModel.current !== current.selected?.id ||
              !current.selected?.reasoningEfforts?.includes(value)
            )
              return;
            draftEffort.current = value;
            editDraft({ modelId: current.selected.id, reasoningEffort: value });
            patch({ error: undefined });
          },
        }
      : models.model;

  function stillAvailable(recorded: AvailableModel) {
    return models.options?.some(
      (item) => item.id === recorded.id && item.name === recorded.name,
    );
  }
  const validQueue =
    !!queue &&
    queue.session === auth.getSnapshot() &&
    queue.session.user === user &&
    !queue.signal.aborted &&
    id === queue.conversationId &&
    !loggingOut &&
    !unavailable &&
    !thread.isError &&
    !history.detailError &&
    !mcp?.signal.aborted &&
    stillAvailable(queue.model) &&
    queue.items.every(
      ({ model, reasoningEffort }) =>
        stillAvailable(model) &&
        (!reasoningEffort ||
          models.options?.some(
            (option) =>
              option.id === model.id &&
              option.reasoningEfforts?.includes(reasoningEffort),
          )),
    );
  const plain =
    !skill &&
    !attachments.length &&
    !selected.length &&
    plugin === undefined &&
    !computer;
  // Files are durable after admission. Device capabilities and private
  // approvals, unlike file references, still require the live connection.
  const canBackground =
    phase === "sending" &&
    !!turn &&
    assistant?.role === "assistant" &&
    !("pluginSelection" in turn.input) &&
    !turn.deviceBound &&
    !queue?.items.length &&
    !confirmation &&
    !revoked &&
    !loggingOut &&
    !navigating &&
    auth.getSnapshot().user === user &&
    !!id;
  const canStopBackground =
    phase === "idle" &&
    last?.role === "assistant" &&
    last.status === "generating" &&
    !!id &&
    !loggingOut &&
    !unavailable &&
    auth.getSnapshot().user === user;
  const turnAction = canBackground
    ? ("background" as const)
    : canStopBackground
      ? ("stop" as const)
      : undefined;
  const backgroundAssistantId = canBackground ? assistant!.id : undefined;
  const stopAssistantId = canStopBackground ? last!.id : undefined;
  const turnControlKey = turnAction
    ? `${turnAction}|${id}|${backgroundAssistantId ?? stopAssistantId}`
    : undefined;
  const turnPending = !!turnControlKey && turnPendingId === turnControlKey;

  async function runTurnControl(
    action: "background" | "stop",
    conversationId: string,
    assistantId: string,
    key: string,
  ) {
    if (turnControl.current || (action === "background" && (!turn || !gate.hasChat(turn.chat)))) return;
    const session = auth.getSnapshot();
    if (session.user !== user || loggingOut || navigating) return;
    const owner = {
      key,
      conversationId,
      assistantId,
      session,
    };
    turnControl.current = owner;
    setTurnPendingId(key);
    const stillSame = () =>
      auth.getSnapshot() === session &&
      auth.getSnapshot().user === user &&
      id === conversationId;
    try {
      const result = await api.controlCloudTurn(
        conversationId,
        { assistantId, action },
        { baseUrl: window.location.origin, replay: false },
      );
      if (turnControl.current !== owner) return;
      if (!stillSame() || (action === "background" && (!turn || !gate.hasChat(turn.chat)))) return;
      if (turnControl.current.conversationId !== conversationId) return;
      if (!result?.accepted) {
        patch({
          error:
            action === "background"
              ? "云端未能将该回答转入后台，当前会话仍在继续。"
              : "云端未能停止该后台任务，请稍后重试。",
        });
        return;
      }
      if (action === "background") {
        // Release only the stream this turn still owns. If a previous
        // response or a newer turn already took over, gate.cancel() is a
        // no-op for us and leaves the new turn's reader untouched.
        cancelQueue();
        gate.cancel();
        patch({ turn: undefined, phase: "idle", error: undefined });
      } else {
        patch({ error: undefined });
      }
      history.refreshList(conversationId);
      // Re-enabling the history query refreshes it on foreground handoff.
      if (action === "stop") void thread.refetch();
    } catch {
      if (turnControl.current === owner && stillSame()) {
        patch({
          error:
            action === "background"
              ? "无法将回答转入后台，请检查网络后重试。"
              : "无法停止后台任务，请检查网络后重试。",
        });
      }
    } finally {
      if (turnControl.current === owner) {
        turnControl.current = undefined;
        setTurnPendingId(undefined);
      }
    }
  }
  const canEnqueue =
    !!validQueue &&
    !turnPending &&
    !!models.selected &&
    plain &&
    phase === "sending" &&
    !queue.confirmed &&
    queue.items.length < 10 &&
    !!draft.trim() &&
    draft.length <= 16000;

  function enqueue() {
    if (
      !canEnqueue ||
      !queue ||
      !models.selected ||
      draftModel.current !== models.selected.id ||
      queueOwner.current !== queue ||
      !gate.activeIn(queue.conversationId) ||
      queue.signal.aborted ||
      auth.getSnapshot() !== queue.session ||
      chosen.current !== undefined
    )
      return;
    const effort = supportedEffort(models.selected, draftEffort.current);
    const item = {
      id: crypto.randomUUID(),
      content: draft,
      model: models.selected,
      ...(effort && { reasoningEffort: effort }),
    };
    publishQueue({ ...queue, items: [...queue.items, item] });
    setDrafts((previous) => {
      const latest = previous[key];
      if (!latest || latest.content !== draft) return previous;
      return { ...previous, [key]: { ...latest, content: "" } };
    });
  }
  function cancelItem(itemId: string) {
    const current = queueOwner.current;
    if (!current || current.signal !== queue?.signal) return;
    const items = current.items.filter((item) => item.id !== itemId);
    if (!items.length && current.confirmed) cancelQueue();
    else publishQueue({ ...current, items });
  }

  // A successful SSE finish is only half of the proof. Consume a queued
  // question once, after the matching assistant is the settled history tail.
  const drain = useEffectEvent((candidate: Queue) => {
    if (candidate !== queueOwner.current) return;
    if (
      !validQueue ||
      candidate.session !== auth.getSnapshot() ||
      candidate.signal.aborted
    ) {
      cancelQueue();
      return;
    }
    if (!candidate.confirmed) return;
    if (
      blocked ||
      !plain ||
      !models.isCurrent() ||
      !history.isCurrent() ||
      (last?.modelId ?? history.modelId) !== candidate.model.id ||
      last?.id !== candidate.confirmed ||
      last.clientMessageId !== candidate.clientMessageId ||
      last.role !== "assistant" ||
      last.status !== "completed" ||
      last.redacted ||
      !candidate.items.length
    ) {
      cancelQueue();
      return;
    }
    void submit(undefined, candidate.items[0]);
    if (candidate === queueOwner.current) cancelQueue();
  });
  useEffect(() => {
    if (!queue) return;
    if (
      validQueue &&
      (!queue.confirmed ||
        phase !== "idle" ||
        refreshing ||
        navigating ||
        routeId !== queue.conversationId ||
        !history.modelId ||
        thread.isFetching)
    )
      return;
    const timer = setTimeout(() => drain(queue), 0);
    return () => clearTimeout(timer);
  }, [
    queue,
    validQueue,
    phase,
    refreshing,
    navigating,
    routeId,
    history.modelId,
    thread.isFetching,
  ]);

  async function submit(retryOf?: string, deferred?: PendingText) {
    const targetModel =
      deferred?.model ?? (retryOf ? retryModel : models.selected);
    if (
      blocked ||
      !targetModel ||
      !stillAvailable(targetModel) ||
      activeDraft.current !== key ||
      draftModel.current !== models.selected?.id ||
      (deferred
        ? queueOwner.current?.items[0] !== deferred
        : !!queueOwner.current?.confirmed) ||
      plugin === null ||
      chosen.current !== plugin ||
      (plugin && toolEpoch !== pickerVersion.current) ||
      !models.selected ||
      auth.getSnapshot().user !== user ||
      (retryOf !== undefined &&
        (retryOf !== retryableId || mcp?.signal.aborted))
    )
      return;
    const tools = retryOf || deferred ? [] : selected;
    const files = retryOf || deferred ? emptyAttachments : attachments;
    if (files.length && (plugin || tools.length)) {
      patch({ error: "附件不能与插件或工具一起发送，请分开发送。" });
      return;
    }
    // A computer is only for a fresh foreground message. Retries and queued
    // items never carry it; mixing with MCP, plugins, selected tools or a
    // hand-picked skill is an error, never a silent drop.
    const device = retryOf || deferred ? undefined : computer;
    const project = retryOf || deferred ? undefined : fileGrant;
    if (!retryOf && !deferred && fileOwner.current !== project?.projectId) return;
    const fileDevice = project ? crypto.randomUUID() : undefined;
    if (
      device &&
      (plugin || tools.length || skill || mcp?.signal.aborted)
    ) {
      patch({
        error: mcp?.signal.aborted
          ? "工具连接已断开，请移除操作电脑后再发送。"
          : "操作电脑不能与插件、工具或手选技能一起发送，请移除其中一项。",
      });
      return;
    }
    if (
      plugin &&
      (!mcp ||
        !validToolChoice(tools, plugin) ||
        !models.isCurrent() ||
        (id && !history.isCurrent()))
    ) {
      if (!plugin.options.current()) remember(null);
      else patch({ error: "请核对所选工具和当前会话后再发送。" });
      return;
    }
    const clientMessageId = deferred?.id ?? crypto.randomUUID();
    const modelId = targetModel.id;
    // Retries and plugin messages carry no effort. A queued item uses only
    // the effort frozen with its own model snapshot, never a newer selection.
    const effort =
      retryOf || plugin
        ? undefined
        : supportedEffort(
            targetModel,
            deferred ? deferred.reasoningEffort : draftEffort.current,
          );
    const parsed = (
      plugin ? sendPluginMessageSchema : sendMessageSchema
    ).safeParse(
      deferred
        ? {
            clientMessageId,
            modelId,
            content: deferred.content,
            ...(effort && { reasoningEffort: effort }),
          }
        : retryOf
          ? { clientMessageId, retryOf }
          : {
              clientMessageId,
              modelId,
              content:
                files.length && !draft.trim() ? "请结合附件内容回答。" : draft,
              ...(effort && { reasoningEffort: effort }),
              ...(files.length && attachmentPayload(files)),
              ...toolSelection(tools),
              ...(plugin && { pluginSelection: pluginSelection(plugin) }),
              ...(skill && { skillId: skill.id, skillVersion: skill.version }),
              ...(device && { computerDeviceId: device.id }),
              ...(fileDevice && { computerDeviceId: fileDevice }),
            },
    );
    if (!parsed.success) {
      patch({
        error: files.length
          ? "请检查附件格式、总大小及消息长度。"
          : "请输入非空消息，最多 16000 个字符。",
      });
      return;
    }
    let approvals: ReturnType<typeof watchApprovals> | undefined;
    // A directory change must retire a tool turn, including one started
    // by a skill. Plain text generation can continue across view changes.
    let checked: ChatPluginChoice | undefined;
    let lostFocus = false;
    let usingMcp =
      !!plugin || tools.length > 0 || (!!retryOf && !!last?.redacted);
    const request = gate.begin(
      id,
      createChatTransport(
        raw,
        (assistantId, part) => {
          if (part.data.kind === "mcp") {
            usingMcp = true;
            if (queueOwner.current?.signal === request?.signal) cancelQueue();
            if (
              lostFocus ||
              mcp?.signal.aborted ||
              (checked && !checked.options.current())
            )
              throw new DOMException("工具权限已变化", "AbortError");
          }
          approvals?.activity(assistantId, part);
        },
        (assistantId, usage) => {
          if (request && current() && !request.signal.aborted)
            patch({ usage: { assistantId, modelId, value: usage } });
        },
      ),
    );
    if (!request) return;
    const connection = project && fileDevice
      ? projectFileTurn(project, user.id, fileDevice, request.signal)
      : undefined;
    if (project) {
      fileRequest.current = {
        key,
        projectId: project.projectId,
        signal: request.signal,
        stop: request.stop,
      };
    }
    const revoke = () => {
      if (usingMcp) request.stop();
    };
    mcp?.signal.addEventListener("abort", revoke);
    const interrupt = () => {
      lostFocus = true;
      if (usingMcp) request.stop();
    };
    const hidden = () => {
      if (window.document?.hidden) interrupt();
    };
    window.addEventListener("blur", interrupt);
    window.document?.addEventListener("visibilitychange", hidden);
    const session = auth.getSnapshot();
    const current = () =>
      gate.owns(request) &&
      auth.getSnapshot() === session &&
      session.user === user;
    const input = parsed.data;
    let completed: string | undefined;
    try {
      setSelected([]);
      remember(undefined);
      retirePicker();
      // The selected computer applies to this one message only. Clear it as
      // soon as the send is admitted so no later draft or turn reuses it.
      if (device && !retryOf && !deferred)
        setDrafts((previous) => {
          const latest = previous[key];
          if (!latest?.computer) return previous;
          const copy = { ...latest };
          delete copy.computer;
          return { ...previous, [key]: copy };
        });
      if (plugin && mcp) {
        patch({ phase: "creating", error: undefined });
        checked = await checkPluginChoice(mcp, plugin, request.signal).catch(
          () => undefined,
        );
        if (!current()) return;
        request.signal.throwIfAborted();
        if (!checked || !checked.options.current()) {
          remember(null);
          return;
        }
        checked.options.signal.addEventListener("abort", revoke);
      }
      if (tools.length) {
        patch({ phase: "creating", error: undefined });
        const allowed =
          mcp &&
          (await checkChatTools(mcp, tools, request.signal).catch(() => false));
        if (!current()) return;
        request.signal.throwIfAborted();
        if (!allowed) {
          patch({ error: "工具不可用或已变更，请重新选择本轮工具。" });
          return;
        }
      }
      let conversationId = id;
      if (!conversationId) {
        patch({ phase: "creating", modelId, error: undefined });
        const created = await createConversation(
          api,
          { clientConversationId: crypto.randomUUID(), modelId },
          request.signal,
        );
        if (!current()) return;
        request.signal.throwIfAborted();
        if (created.modelId !== modelId) {
          patch({ error: "会话模型与选择不一致，请重新加载。" });
          return;
        }
        conversationId = created.id;
        request.id = conversationId;
      }
      if (checked && !checked.options.current()) {
        remember(null);
        return;
      }
      const target = conversationId;
      if (connection) {
        patch({ phase: "creating", modelId, error: undefined });
        try {
          await connection.open(target);
        } catch {
          if (current())
            patch({
              error: request.signal.aborted
                ? "已取消发送。"
                : "无法连接项目文件。请检查本机授权，或关闭项目文件访问后再发送。",
            });
          return;
        }
        if (!current()) return;
        request.signal.throwIfAborted();
      }
      if ("content" in input && !deferred) {
        setDrafts((previous) => {
          const next = { ...previous };
          const latest = previous[key] ?? emptyDraft;
          delete next[key];
          // Keep an explicit recovery copy until completion, even if navigating
          // away cancels this request before we can check its final status.
          next[target] = {
            content: latest.content === draft ? "" : latest.content,
            skill: latest.skill === skill ? null : latest.skill,
            attachments:
              previous[key]?.attachments === files
                ? undefined
                : previous[key]?.attachments,
            ...(latest.reasoningEffort && {
              modelId: latest.modelId,
              reasoningEffort: latest.reasoningEffort,
            }),
            recovery: draft || skill ? { content: draft, skill } : undefined,
          };
          return next;
        });
      }

      function restoreRejectedDraft() {
        if (!("content" in input) || deferred) return;
        setDrafts((previous) => {
          const latest = previous[target];
          // Never attach a failed selection to a different question or replace
          // a later selection. The original stays available for manual recovery.
          if (
            latest.skill ||
            latest.attachments?.length ||
            ((skill || files.length) && latest.content)
          )
            return previous;
          return {
            ...previous,
            [target]: {
              content: [draft, latest.content].filter(Boolean).join("\n"),
              skill,
              ...(files.length && { attachments: files }),
              ...(device && { computer: device }),
              ...(effort && { modelId, reasoningEffort: effort }),
            },
          };
        });
      }

      let approvalError: string | undefined;
      if (mcp && !mcp.signal.aborted && !connection) {
        approvals = watchApprovals(mcp, {
          conversationId,
          modelId,
          modelName: targetModel.name,
          skill: retryOf ? null : skill,
          selected: tools,
          plugin: checked,
          approvals: chatApprovalApi(services),
          retry: !!retryOf,
          current,
          signal: request.signal,
          show,
          stop() {
            approvalError = "工具确认已失效或连接中断，请核对会话记录。";
            request.stop();
          },
        });
      }

      // Do not retain raw bodies or private file references in the live projection.
      const projected =
        "attachments" in input || "fileRefs" in input
          ? {
              ...input,
              attachments: undefined,
              ...("fileRefs" in input && { fileRefs: undefined }),
            }
          : input;
      const active = {
        modelId,
        modelName: targetModel.name,
        conversationId,
        input: projected,
        ...(files.length && {
          attachmentNames: files.map((file) => file.name),
        }),
        chat: request.chat,
        ...(deferred && {
          queuedReply: {
            id: crypto.randomUUID(),
            role: "assistant" as const,
            parts: [],
          },
        }),
        deviceBound:
          !!connection || tools.some((tool) => tool.transport === "stdio") || (!!device && !device.kind),
        projectBound: !!connection,
        withdrawn: () =>
          usingMcp &&
          (!!mcp?.signal.aborted ||
            (!!checked &&
              (!checked.options.current() || request.signal.aborted))),
        createdAt: new Date().toISOString(),
        status: "generating" as const,
      };
      if (
        !usingMcp &&
        !skill &&
        !device &&
        !connection &&
        !retryOf &&
        !files.length &&
        !mcp?.signal.aborted
      ) {
        publishQueue({
          session,
          conversationId,
          model: targetModel,
          signal: request.signal,
          clientMessageId,
          items: deferred ? queueOwner.current!.items.slice(1) : [],
        });
      }
      const nextScreen: Partial<Screen> = {
        id: conversationId,
        modelId: models.selected.id,
        turn: active,
        phase: "sending",
        error: undefined,
        usage: undefined,
      };
      // A timer drains the queue. Commit the handoff before the next POST so
      // the completed model cannot remain visible as the active model.
      if (deferred) flushSync(() => patch(nextScreen));
      else patch(nextScreen);
      if (!id) {
        filePreference.promote(target);
        router.replace(`/chat/${conversationId}`, { scroll: false });
        // Opening saved history can leave draftSlot unchanged. Only the
        // successful creation path knows which draft became this conversation.
        setCreatedChat({ slot: key, id: conversationId });
      }
      let sendFailure: unknown;
      const status = await request
        .send(conversationId, input)
        .finally(() => {
          approvals?.close();
          approvals = undefined;
          return connection?.close();
        })
        .catch((error: unknown) => {
          sendFailure = error;
          return "failed" as const;
        });
      if (!current()) return;
      const failure = sendFailure ?? request.chat.error;
      if (failure instanceof AttachmentError) {
        restoreRejectedDraft();
        patch({ turn: undefined, error: failure.message });
        history.refreshList(target);
        return;
      }
      if (failure instanceof ApiError && failure.status === 403) {
        // The server refused admission. Restore the exact draft immediately,
        // without waiting for a history read or replacing later edits.
        restoreRejectedDraft();
        throw failure;
      }
      const skillError =
        failure instanceof SkillError
          ? failure.message + (retryOf ? "。请作为新问题发送。" : "")
          : undefined;
      if (failure instanceof SkillError && failure.status === 409) {
        restoreRejectedDraft();
        patch({ turn: undefined, error: skillError });
        if (retryOf && last?.redacted) await thread.refetch();
        else history.refreshList(target);
        return;
      }
      const existing =
        failure instanceof DuplicateMessageError ? failure.existing : undefined;
      const settled = {
        ...active,
        status,
        existing,
        withdrawn: () => !!checked || !!mcp?.signal.aborted,
      };
      const started =
        request.chat.lastMessage?.role === "assistant" || !!existing;
      const error =
        existing || status === "completed"
          ? undefined
          : status === "stopped"
            ? "已停止回答。"
            : (skillError ??
              chatError(failure, "回答未完成，请核对会话记录后再试。"));
      patch({ turn: settled, phase: "checking", error });

      const stored = await history
        .reconcile(conversationId, current)
        .catch(() => undefined);
      if (!current()) return;
      const confirmed = stored?.find(
        (message) =>
          message.role === "assistant" &&
          message.clientMessageId === clientMessageId,
      );
      const accepted = started || !!confirmed;
      if (
        status === "completed" &&
        !failure &&
        !usingMcp &&
        !request.signal.aborted &&
        !approvalError &&
        confirmed?.status === "completed" &&
        !confirmed.redacted &&
        confirmed.id === request.chat.lastMessage?.id &&
        stored?.at(-1) === confirmed
      )
        completed = confirmed.id;
      if (!accepted) {
        restoreRejectedDraft();
      } else if (
        confirmed?.status === "completed" ||
        existing?.status === "completed" ||
        status === "completed"
      ) {
        setDrafts((previous) => ({
          ...previous,
          [target]: {
            ...(previous[target] ?? emptyDraft),
            recovery: undefined,
          },
        }));
      }
      patch({
        turn:
          !checked && accepted && confirmed?.status !== "completed"
            ? settled
            : undefined,
        error:
          approvalError ??
          (!skillError &&
          confirmed &&
          (confirmed.status !== "generating" ||
            (status === "stopped" && confirmed.redacted))
            ? undefined
            : (error ??
              (stored ? undefined : "暂时无法核对会话记录，请重新加载。"))),
      });
    } catch (error) {
      if (!current()) return;
      if (error instanceof ApiError && error.status === 403) {
        patch({ turn: undefined, phase: "checking" });
        // A 403 can also be an origin rejection. Only the refreshed list
        // determines whether to show a read-only or revoked selection.
        // The model can remain available after a tool grant is withdrawn.
        if (retryOf && last?.redacted) await thread.refetch();
        if (!current()) return;
        const allowed = await models.recheckAfterRejection(modelId);
        if (current() && allowed)
          patch({ error: chatError(error, "本次请求被拒绝。") });
        return;
      }
      patch({
        error: request.signal.aborted
          ? "已取消发送。"
          : chatError(
              error,
              id ? "发送失败，请重新加载记录。" : "创建会话失败，请稍后再试。",
            ),
      });
      history.refreshList();
    } finally {
      if (connection) {
        const closed = await connection.close();
        if (fileRequest.current?.signal === request.signal)
          fileRequest.current = undefined;
        if (!closed && current())
          patch({ error: "未能确认项目文件连接已关闭，请检查本机授权和连接状态。" });
      }
      const owned = queueOwner.current;
      if (owned?.signal === request.signal) {
        if (
          completed &&
          owned.items.length &&
          current() &&
          !request.signal.aborted
        ) {
          publishQueue({ ...owned, confirmed: completed });
        } else cancelQueue();
      }
      if (current())
        patch({ phase: "idle", ...(plugin && { turn: undefined }) });
      window.removeEventListener("blur", interrupt);
      window.document?.removeEventListener("visibilitychange", hidden);
      checked?.options.signal.removeEventListener("abort", revoke);
      approvals?.close();
      mcp?.signal.removeEventListener("abort", revoke);
      gate.finish(request);
    }
  }

  function select(next: string | null) {
    const row = history.conversations.find((item) => item.id === next);
    if (next && !row) return;
    setLocated(row?.match && history.term ? { id: row.id, term: history.term,
      messageId: row.match.messageId, partId: row.match.partId } : undefined);
    openRoute(next);
  }

  function openRoute(next: string | null) {
    if (loggingOut) return;
    if (next && next === id) return;
    cancelQueue();
    setSelected([]);
    remember(undefined);
    dropComputer();
    if (turnControl.current) {
      turnControl.current = undefined;
      setTurnPendingId(undefined);
    }
    gate.cancel();
    if (next === null && routeId === null) {
      setScreen(openScreen(null));
      models.refresh();
    }
    navigate(() =>
      router.push(next ? `/chat/${next}` : "/chat", { scroll: false }),
    );
  }

  async function logout() {
    if (loggingOut) return;
    cancelQueue();
    setSelected([]);
    remember(undefined);
    dropComputer();
    if (turnControl.current) {
      turnControl.current = undefined;
      setTurnPendingId(undefined);
    }
    gate.cancel();
    setLogoutStatus("pending");
    try {
      await auth.logout();
    } catch {
      if (auth.getSnapshot().user === user) {
        setLogoutStatus("failed");
        setScreen(openScreen(routeId));
        history.refreshList();
        if (id) void thread.refetch();
      }
    }
  }

  const error = missing
    ? "无效的会话地址，请选择其他会话。"
    : (screen.error ??
      (thread.error
        ? chatError(thread.error, "消息加载失败，请重新加载。")
        : history.detailError
          ? chatError(history.detailError, "会话标题加载失败，请重新加载。")
          : !sending && waiting
            ? "回答仍在生成中，可重新加载查看进度。"
            : null));

  return {
    userId: String(user.id),
    logoutStatus,
    cancelQueue,
    conversationId: id,
    ...history.props,
    currentTitle: history.currentTitle,
    modelOptions: models.options,
    checkingModels: models.isFetching,
    refreshForAgent: models.refreshForAgent,
    model:
      missing ||
      unavailable ||
      (history.detailError && !history.modelId && !screen.modelId)
        ? null
        : composerModel,
    onSelectModel(modelId) {
      if (
        auth.getSnapshot().user !== user ||
        loggingOut ||
        navigating ||
        (phase !== "idle" && phase !== "sending") ||
        activeDraft.current !== key ||
        models.model.kind !== "select" ||
        !models.model.options.some((item) => item.id === modelId)
      )
        return;
      if (modelId !== models.selected?.id) {
        retirePicker();
        if (chosen.current) remember(null);
        draftEffort.current = undefined;
      }
      draftModel.current = modelId;
      editDraft({ modelId, reasoningEffort: draftEffort.current });
      patch({ error: undefined });
    },
    onReloadModels: models.refresh,
    onUpdateConversation,
    onDeleteConversation,
    messages,
    searchTarget: target,
    searchExcerpt: !revoked && !loggingOut && !navigating && deleting !== id &&
      auth.getSnapshot().user === user ? history.searchExcerpt : undefined,
    onCloseSearch: () => setLocated(undefined),
    pluginHistory:
      !revoked &&
      !loggingOut &&
      !navigating &&
      deleting !== id &&
      auth.getSnapshot().user === user
        ? history.pluginHistory
        : undefined,
    draft,
    skill,
    usage:
      !revoked &&
      !loggingOut &&
      !navigating &&
      auth.getSnapshot().user === user &&
      displayed?.role === "assistant" &&
      displayed.conversationId === id &&
      displayed.status === "completed" &&
      (!displayed.modelId ||
        models.options?.some((item) => item.id === displayed.modelId)) &&
      !displayed.redacted &&
      displayed.id === screen.usage?.assistantId &&
      models.selected?.id === screen.usage.modelId
        ? screen.usage.value
        : undefined,
    attachments,
    projectFiles: access && !revoked && !loggingOut
      ? {
          name: access.name,
          enabled: filesEnabled,
          suspended: phase === "sending" ? !turn?.projectBound : fileConflict,
          toggle() {
            if (
              auth.getSnapshot().user !== user ||
              activeDraft.current !== key ||
              navigating || (sending && !filesEnabled)
            ) return;
            if (filesEnabled) {
              fileOwner.current = undefined;
              fileRequest.current?.stop();
            }
            filePreference.toggle();
          },
        }
      : undefined,
    computer:
      !revoked && !loggingOut
        ? {
            selected: computer,
            choose(device: CloudComputerDevice) {
              if (
                auth.getSnapshot().user !== user ||
                loggingOut ||
                navigating ||
                unavailable ||
                (mcp && mcp.signal.aborted) ||
                activeDraft.current !== key ||
                gate.activeIn(id ?? "") ||
                (phase !== "idle" && phase !== "sending") ||
                !device ||
                !device.id ||
                !device.name.trim()
              )
                return;
              editDraft({ computer: { id: device.id, name: device.name, kind:device.kind } });
              patch({ error: undefined });
            },
            remove() {
              if (activeDraft.current !== key || !composer?.computer) return;
              editDraft({ computer: undefined });
              patch({ error: undefined });
            },
          }
        : undefined,
    onAttachmentsChange(next: CloudAttachment[]) {
      if (
        loggingOut ||
        navigating ||
        auth.getSnapshot().user !== user ||
        activeDraft.current !== key
      )
        return;
      if (phase !== "idle" || queueOwner.current || gate.activeIn(id ?? "")) {
        if (next.length)
          patch({ error: "排队仅支持文字，请等本轮回答结束后再添加附件。" });
        return;
      }
      if (next.length && !cloudAttachmentsSchema.safeParse(next).success) {
        patch({ error: "请检查附件格式、数量及文件大小。" });
        return;
      }
      editDraft({
        attachments: next.length
          ? next.map(copyAttachment)
          : undefined,
      });
      patch({ error: undefined });
    },
    queue:
      validQueue && queue
        ? { items: queue.items, cancel: cancelItem, canEnqueue, enqueue }
        : undefined,
    tools:
      mcp && !mcp.signal.aborted && !revoked && !sending && !loggingOut
        ? {
            api: mcp,
            userId: user.id,
            selected,
            plugin: plugin ?? undefined,
            pluginExpired: plugin === null,
            change(next) {
              if (
                pickerVersion.current === toolEpoch &&
                chosen.current === plugin &&
                validToolChoice(next, plugin ?? undefined)
              )
                setSelected(next);
            },
            choose(next, choice) {
              if (
                pickerVersion.current !== toolEpoch ||
                chosen.current !== plugin ||
                mcp.signal.aborted ||
                auth.getSnapshot().user !== user ||
                gate.activeIn(id ?? "")
              )
                return;
              if (!validToolChoice(next, choice)) {
                if (choice) remember(null);
                patch({
                  error:
                    "请选择有效的工具来源，同一工具只能选一次，共计最多 16 项。",
                });
                return;
              }
              setSelected(next.slice());
              remember(
                choice && {
                  options: choice.options,
                  selected: choice.selected.slice(),
                },
              );
              patch({ error: undefined });
            },
            epoch: toolEpoch,
          }
        : undefined,
    confirmation:
      sending && !revoked && !mcp?.signal.aborted ? confirmation : undefined,
    onSkillChange: (value) => editDraft({ skill: value }),
    onDraftChange: (value) => editDraft({ content: value }),
    onRecoverDraft:
      phase === "idle" &&
      composer?.recovery &&
      !draft &&
      !skill &&
      !attachments.length
        ? () =>
            setDrafts((previous) => {
              const latest = previous[key];
              if (
                !latest?.recovery ||
                latest.content ||
                latest.skill ||
                latest.attachments?.length
              )
                return previous;
              return { ...previous, [key]: latest.recovery };
            })
        : undefined,
    onNew: () => {
      if (loggingOut) return;
      setDraftSlot(crypto.randomUUID());
      select(null);
    },
    draftSlot,
    createdChat,
    removedChat,
    // A restored desktop tab can precede pagination. Use the same authenticated
    // detail request as a direct link without modifying the history list.
    openSavedChat(next) {
      if (!sending && conversationParamsSchema.safeParse({ id: next }).success)
        openRoute(next);
    },
    openDraft(slot: string) {
      if (sending || loggingOut) return;
      setDraftSlot(slot);
      select(null);
    },
    onSelect: select,
    onSend: () => void submit(),
    onRetry(assistantId) {
      // A focus refetch can start before React commits its pending state.
      if (!models.isCurrent() || !history.isCurrent()) return "checking";
      void submit(assistantId);
    },
    onStop() {
      cancelQueue();
      gate.stop();
    },
    onLogout: () => void logout(),
    onReload: () => {
      if (phase !== "idle" || loggingOut) return;
      patch({ error: undefined });
      models.refresh();
      history.refreshList();
      if (id) void thread.refetch();
    },
    onOlderMessages: () => {
      if (thread.hasNextPage && !thread.isFetching) void thread.fetchNextPage();
    },
    hasOlderMessages: thread.hasNextPage,
    loadingMessages: !!id && !turn && thread.isLoading,
    inspectorUnavailable:
      (!!id && revoked) ||
      loggingOut ||
      navigating ||
      auth.getSnapshot().user !== user,
    loadingOlderMessages: thread.isFetchingNextPage,
    sending,
    canStop: sending && !loggingOut && !navigating && !turnPending,
    turnControl:
      turnAction && turnControlKey && id
        ? {
            action: turnAction,
            pending: turnPending,
            run() {
              const assistantId =
                turnAction === "background"
                  ? backgroundAssistantId
                  : stopAssistantId;
              if (!assistantId || !id) return;
              void runTurnControl(turnAction, id, assistantId, turnControlKey);
            },
          }
        : undefined,
    sendDisabled: blocked || !!queue?.confirmed,
    retryableId,
    checkingRetryId: refreshing ? retryTarget : null,
    error:
      plugin === null
        ? "插件工具已失效，请重新选择工具或明确移除插件。"
        : error,
  };
}
