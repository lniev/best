import {
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import type {
  AvailableModelList,
  ChatMessage,
  LocalTask,
} from "@best/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { chatModelsKey } from "./use-chat-models";
import { WorkspaceApiContext } from "../../api";
import {
  cloudPrompt,
  localExchange,
  nativePrompt,
  predictionPreferences,
  predictionModelId,
  usesNativePrediction,
  suggestionKey,
  type NativeReader,
} from "../_lib/prompt-suggestions";

export function usePredictionSettings(userId: string) {
  const preferences = useMemo(() => predictionPreferences(userId), [userId]);
  return useSyncExternalStore(
    preferences.subscribe,
    preferences.read,
    preferences.server,
  );
}

type Options = {
  userId: string;
  active: boolean;
  draft: string;
  edit(value: string): void;
  blocked: boolean;
} & (
  | {
      source: "cloud";
      message?: ChatMessage;
      conversationId: string | null;
      sending: boolean;
    }
  | {
      source: "local";
      task?: LocalTask;
      reader?: NativeReader;
      agentId?: string;
    }
);

export function usePromptSuggestion(options: Options) {
  const { userId, active, draft, blocked, edit } = options;
  const services = useContext(WorkspaceApiContext);
  const catalog = useQueryClient();
  const settings = usePredictionSettings(userId);
  const { enabled, model } = settings;
  const local = options.source === "local";
  const task = local ? options.task : undefined;
  const message = !local ? options.message : undefined;
  const running = local
    ? task?.status === "running" || task?.status === "waiting"
    : message?.status === "generating";
  const complete = local
    ? task?.status === "completed" && !task.compact && !task.guide
    : message?.role === "assistant" &&
      message.status === "completed" &&
      !message.redacted &&
      !!message.content.trim();
  const ready = local || !options.sending;
  const conversation = local ? task?.conversationId : options.conversationId;
  const turn = local ? task?.id : message?.clientMessageId;
  const nativeAgent = local && usesNativePrediction(settings, options.agentId);
  const native = model === "native" || nativeAgent;
  const eligible =
    active &&
    (!!services || nativeAgent) &&
    enabled &&
    !!turn &&
    !!conversation &&
    (local
      ? task?.agentId === options.agentId && (!native || nativeAgent)
      : message?.conversationId === conversation);
  const key = eligible
    ? [
        userId,
        options.source,
        conversation,
        turn,
        native ? "native" : model,
      ].join(":")
    : "";
  const empty = !draft && !blocked;
  const armed = useRef("");
  const [prediction, show] = useState<{ key: string; text: string }>();
  const [dismissed, dismiss] = useState("");
  const fetchPrompt = useEffectEvent(
    async (expected: string, signal: AbortSignal) => {
      if (
        expected !== key ||
        !empty ||
        !complete ||
        !ready ||
        (services && String(services.auth.getSnapshot().user?.id) !== userId) ||
        signal.aborted
      )
        return null;
      if (options.source === "local" && native) {
        return options.reader && options.task
          ? nativePrompt(
              options.reader,
              Number(userId),
              options.task.id,
              signal,
            )
          : null;
      }
      if (!services) return null;
      const { api } = services;
      // Use the existing account catalog once at completion, not on each token.
      // Never send a local exchange when the selected model is unavailable.
      const state = catalog.getQueryState<AvailableModelList>(
        chatModelsKey(Number(userId)),
      );
      const modelId =
        state?.status === "success"
          ? predictionModelId(model, state.data?.list)
          : undefined;
      if (!native && !modelId) return null;
      if (options.source === "local") {
        if (!options.task || !modelId) return null;
        const input = localExchange(options.task, modelId);
        return input ? cloudPrompt(api, input, signal) : null;
      }
      if (!message || !conversation) return null;
      return cloudPrompt(
        api,
        {
          source: "cloud",
          conversationId: conversation,
          messageId: message.id,
          ...(!native && { modelId }),
        },
        signal,
      );
    },
  );
  // Only a transition witnessed by this composer can request a prediction.
  // Replaying a completed history, switching accounts, or clearing a draft
  // must not spend another request or resurrect a dismissed suggestion.
  useEffect(() => {
    if (!key) {
      armed.current = "";
      return;
    }
    if (running) {
      armed.current = key;
      return;
    }
    if (!ready) return;
    if (armed.current !== key || !complete || !empty || dismissed === key) {
      armed.current = "";
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      armed.current = "";
      void fetchPrompt(key, controller.signal)
        .then((text) => {
          if (text && !controller.signal.aborted) show({ key, text });
        })
        .catch(() => {
          /* Prediction failures never change the chat. */
        });
    }, 80);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [key, running, ready, complete, empty, dismissed]);
  const visible =
    !!key &&
    complete &&
    ready &&
    empty &&
    dismissed !== key &&
    prediction?.key === key;
  if (prediction && !visible) show(undefined);
  const text = visible ? prediction?.text : undefined;
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      !text ||
      event.defaultPrevented ||
      event.currentTarget.value ||
      event.currentTarget.readOnly
    )
      return false;
    const action = suggestionKey(event);
    if (!action) return false;
    event.preventDefault();
    event.stopPropagation();
    dismiss(key);
    if (action === "accept") edit(text);
    return true;
  }
  return {
    text,
    onKeyDown,
    requestNative: nativeAgent,
    attributes: text
      ? {
          "data-prompt-suggestion": "",
          "aria-description": "智能输入建议，按 Tab 采纳，按 Esc 忽略",
          title: "Tab 采纳建议 · Esc 忽略",
        }
      : {},
  };
}
