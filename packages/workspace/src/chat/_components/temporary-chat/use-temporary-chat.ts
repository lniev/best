import { useLayoutEffect, useEffectEvent, useRef, useState } from "react";
import type { UIMessageChunk } from "ai";
import type {
  AgentUsage,
  CloudAttachment,
  CloudReasoningEffort,
  TemporaryMessage,
} from "@best/contracts";
import { useWorkspaceApi } from "../../../api";
import { useChatModels } from "../../_hooks/use-chat-models";
import { chatError } from "../../_lib/chat-state";
import { sendTemporaryMessage } from "../../_lib/chat-transport";
import type { ChatModel } from "../../_lib/chat-view";

export type TemporaryTurn = {
  id: string;
  content: string;
  names: string[];
  answer: string;
  status: "generating" | "completed" | "stopped" | "failed";
  modelId: string;
  modelName: string;
  usage?: AgentUsage;
};

type TemporaryHistory = NonNullable<TemporaryMessage["history"]>;
const MAX_HISTORY_ENTRIES = 128;
const MAX_HISTORY_CHARS = 128000;
const MAX_CONTENT_CHARS = 16000;
const ATTACHMENT_ONLY_CONTENT = "请结合附件内容回答。";

// Extract the newest whole pairs. Attachments and their names stay out of later turns.
export function buildTemporaryHistory(
  turns: readonly TemporaryTurn[],
): TemporaryHistory | undefined {
  const history: TemporaryHistory = [];
  let chars = 0;
  for (let index = turns.length - 1; index >= 0; index--) {
    const turn = turns[index];
    if (turn.status !== "completed") continue;
    if (!turn.content.trim() || !turn.answer.trim()) continue;
    const size = turn.content.length + turn.answer.length;
    if (
      history.length + 2 > MAX_HISTORY_ENTRIES ||
      chars + size > MAX_HISTORY_CHARS
    )
      break;
    history.push(
      { role: "assistant", content: turn.answer },
      { role: "user", content: turn.content },
    );
    chars += size;
  }
  return history.length ? history.reverse() : undefined;
}

function supportedEffort(
  efforts: CloudReasoningEffort[] | undefined,
  value: CloudReasoningEffort | undefined,
): CloudReasoningEffort | undefined {
  return value && value !== "none" && efforts?.includes(value)
    ? value
    : undefined;
}

function copyAttachment(attachment: CloudAttachment): CloudAttachment {
  return attachment.kind === "text"
    ? { kind: "text", name: attachment.name, text: attachment.text }
    : { kind: "image", name: attachment.name, data: attachment.data };
}

export function useTemporaryChat(onClose: () => void) {
  const { auth, raw } = useWorkspaceApi();
  const [owner] = useState(() => auth.getSnapshot());
  const [sessionId] = useState(() => crypto.randomUUID());
  const userId = owner.status === "authenticated" ? owner.user.id : null;
  const active = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const [turns, setTurns] = useState<TemporaryTurn[]>([]);
  const [draft, setDraft] = useState("");
  const [items, setItems] = useState<CloudAttachment[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const [effort, setEffort] = useState<CloudReasoningEffort | undefined>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const models = useChatModels(userId ?? -1, null, selectedId);
  const currentModel =
    userId === null ? ({ kind: "loading" } as const) : models.model;
  const dismiss = useEffectEvent(onClose);
  const isCurrent = () => mounted.current && auth.getSnapshot() === owner;

  function patchTurn(
    id: string,
    changes: Partial<Pick<TemporaryTurn, "answer" | "status" | "usage">>,
  ) {
    setTurns((current) =>
      current.map((item) => (item.id === id ? { ...item, ...changes } : item)),
    );
  }

  // Abort and forget the active request without touching React state.
  function cancel() {
    const controller = active.current;
    active.current = null;
    controller?.abort();
  }

  // A page restored from the browser's back/forward cache must not reveal this chat.
  useLayoutEffect(() => {
    mounted.current = true;
    const clear = () => {
      mounted.current = false;
      cancel();
      setTurns([]);
      setItems([]);
      setDraft("");
      dismiss();
    };
    const onSession = () => {
      if (owner.status !== "authenticated" || auth.getSnapshot() !== owner)
        clear();
    };
    const unsubscribe = auth.subscribe(onSession);
    onSession();
    window.addEventListener("pagehide", clear);
    return () => {
      unsubscribe();
      window.removeEventListener("pagehide", clear);
      mounted.current = false;
      cancel();
    };
  }, [auth, owner]);

  function selectModel(id: string) {
    if (!isCurrent()) return;
    const options =
      currentModel.kind === "select" ? currentModel.options : undefined;
    if (!options?.some((item) => item.id === id)) return;
    setSelectedId(id);
    setEffort(undefined);
    setError(null);
  }

  function stop() {
    const controller = active.current;
    if (!controller) return;
    cancel();
    setSending(false);
    setTurns((current) => {
      const last = current.at(-1);
      if (last?.status !== "generating") return current;
      return [...current.slice(0, -1), { ...last, status: "stopped" as const }];
    });
  }

  function close() {
    if (!mounted.current) return;
    mounted.current = false;
    cancel();
    onClose();
  }

  function send() {
    if (active.current || !isCurrent() || owner.status !== "authenticated")
      return;
    const option =
      currentModel.kind === "select" && !currentModel.revoked
        ? currentModel.selected
        : undefined;
    if (!option) return;
    const content = draft.trim() ? draft : "";
    if (!content && items.length === 0) return;
    if (content.length > MAX_CONTENT_CHARS) {
      setError("消息内容最多 16000 个字符，请精简后再发送。");
      return;
    }

    const reasoningEffort = supportedEffort(option.reasoningEfforts, effort);
    const history = buildTemporaryHistory(turns);
    const body: TemporaryMessage = {
      clientMessageId: crypto.randomUUID(),
      modelId: option.id,
      content: content || ATTACHMENT_ONLY_CONTENT,
      ...(reasoningEffort && { reasoningEffort }),
      ...(items.length > 0 && {
        // Exclude library reference metadata from the temporary request.
        attachments: items.map(copyAttachment),
      }),
      ...(history && { history }),
    };

    const controller = new AbortController();
    active.current = controller;
    const turnId = body.clientMessageId;
    setTurns((current) => [
      ...current,
      {
        id: turnId,
        content: body.content,
        names: items.map((item) => item.name),
        answer: "",
        status: "generating",
        modelId: option.id,
        modelName: option.name,
      },
    ]);
    setDraft("");
    setItems([]);
    setError(null);
    setSending(true);

    const current = () =>
      active.current === controller && auth.getSnapshot() === owner;

    void (async () => {
      let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined;
      try {
        let usage: AgentUsage | undefined;
        const stream = await sendTemporaryMessage(
          raw,
          body,
          controller.signal,
          (_, value) => {
            usage = value;
          },
        );
        if (!current()) return;
        reader = stream.getReader();
        let text = "";
        let finished = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (!current()) return;
          if (done) break;
          if (!value) continue;
          if (value.type === "text-delta") {
            text += value.delta;
            patchTurn(turnId, { answer: text });
          } else if (value.type === "finish") {
            finished = true;
          } else if (value.type === "abort") {
            patchTurn(turnId, { status: "stopped" });
            return;
          } else if (value.type === "error") {
            throw new Error(value.errorText);
          }
        }
        if (!current()) return;
        const completed = finished && text.trim().length > 0;
        patchTurn(turnId, {
          answer: text,
          status: completed ? "completed" : "failed",
          ...(completed && usage && { usage }),
        });
        if (!completed) setError("回答已结束但未返回内容，请重试。");
      } catch (cause) {
        if (!current()) return;
        patchTurn(turnId, { status: "failed" });
        setError(chatError(cause, "回答生成失败，请稍后再试。"));
      } finally {
        void reader?.cancel().catch(() => {});
        if (active.current === controller) {
          active.current = null;
          setSending(false);
        }
      }
    })();
  }

  const selectable = currentModel.kind === "select" ? currentModel : undefined;
  const efforts = selectable?.selected?.reasoningEfforts;
  const model: ChatModel =
    selectable && efforts?.length
      ? {
          ...selectable,
          reasoningEffort: supportedEffort(efforts, effort) ?? "none",
          onReasoningEffort(value: CloudReasoningEffort) {
            if (!isCurrent() || !efforts.includes(value)) return;
            setEffort(value);
            setError(null);
          },
        }
      : currentModel;

  const latest = turns.at(-1);
  return {
    owner: `temporary:${userId}:${sessionId}`,
    usage: latest && latest.modelId === selectable?.selected?.id && !selectable.revoked
      ? latest.usage
      : undefined,
    turns,
    draft,
    edit: (text: string) => {
      if (isCurrent()) setDraft(text);
    },
    items,
    change: (next: CloudAttachment[]) => {
      if (isCurrent()) setItems(next.slice(0, 10));
    },
    model,
    selectModel,
    reload: () => {
      if (isCurrent()) models.refresh();
    },
    sending,
    error,
    send,
    stop,
    close,
  };
}
