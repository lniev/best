import { z } from "zod";
import {
  readPromptSuggestionText,
  type AvailableModel,
  type LocalTask,
  type NativeSuggestion,
  type PromptSuggestionInput,
} from "@best/contracts";
import type { GeneratedApi } from "../../api";

export type PredictionSettings = {
  enabled: boolean;
  model: string;
  preferNative: boolean;
};
export const defaultPredictor = "deepseek-flash";
const defaults: PredictionSettings = {
  enabled: true,
  model: defaultPredictor,
  preferNative: true,
};
const unavailable = { ...defaults, enabled: false };

export function predictionModelId(
  model: string,
  models?: readonly AvailableModel[],
) {
  return models?.find((item) =>
    model === defaultPredictor ? item.isPredictionDefault : item.id === model,
  )?.id;
}

export function usesNativePrediction(
  settings: PredictionSettings,
  agentId?: string,
) {
  return (
    settings.enabled &&
    (agentId === "codex" || agentId === "claude") &&
    (settings.model === "native" || settings.preferNative)
  );
}

const key = (userId: string) => "best.promptSuggestion.v1." + userId;
const changed = "best:prompt-suggestion-settings";
function readSettings(userId: string) {
  try {
    return window.localStorage.getItem(key(userId)) ?? "";
  } catch {
    return null;
  }
}
export function parseSettings(raw: string | null): PredictionSettings {
  if (raw === "") return defaults;
  if (raw === null) return unavailable;
  try {
    const value = JSON.parse(raw);
    if (
      typeof value?.enabled === "boolean" &&
      typeof value.model === "string" &&
      (value.model === "native" ||
        value.model === defaultPredictor ||
        z.uuid().safeParse(value.model).success)
    )
      return {
        enabled: value.enabled,
        model: value.model,
        preferNative: value.preferNative !== false,
      };
  } catch {
    // Do not override a possible opt-out if the saved value is unreadable.
  }
  return unavailable;
}
export function saveSettings(userId: string, value: PredictionSettings) {
  try {
    window.localStorage.setItem(key(userId), JSON.stringify(value));
    window.dispatchEvent(new Event(changed));
    return true;
  } catch {
    return false;
  }
}
// Avoid touching synchronous storage on streaming renders. Each composer
// subscribes for its own account; an event never transfers preferences.
export function predictionPreferences(userId: string) {
  let current = defaults;
  let raw: string | null | undefined;
  function read() {
    if (raw === undefined) {
      raw = readSettings(userId);
      current = parseSettings(raw);
    }
    return current;
  }
  function subscribe(listener: () => void) {
    const update = () => {
      const next = readSettings(userId);
      if (next === raw) return;
      raw = next;
      current = parseSettings(next);
      listener();
    };
    window.addEventListener(changed, update);
    window.addEventListener("storage", update);
    update();
    return () => {
      window.removeEventListener(changed, update);
      window.removeEventListener("storage", update);
    };
  }
  return { read, subscribe, server: () => defaults };
}

export function localExchange(
  task: LocalTask,
  modelId: string,
): PromptSuggestionInput | null {
  if (
    task.status !== "completed" ||
    task.compact ||
    task.guide ||
    !task.prompt.trim()
  )
    return null;
  let answer = "";
  for (let i = task.events.length - 1; i >= 0 && answer.length < 2400; i--) {
    const event = task.events[i];
    if (event.kind === "answer") answer = event.text.slice(-2400) + answer;
  }
  return answer.trim()
    ? {
        source: "local",
        modelId,
        prompt: task.prompt.trim().slice(0, 1200),
        answer: answer.slice(-2400).trim(),
      }
    : null;
}

export type NativeReader = (
  request: NativeSuggestion,
) => Promise<string | null>;
export async function nativePrompt(
  read: NativeReader,
  userId: number,
  taskId: string,
  signal: AbortSignal,
) {
  if (signal.aborted) return null;
  const cancel = () => {
    void read({ op: "cancel", userId, taskId }).catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const text = await read({ op: "read", userId, taskId });
    return signal.aborted ? null : readPromptSuggestionText(text);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function cloudPrompt(
  api: GeneratedApi,
  input: PromptSuggestionInput,
  signal: AbortSignal,
) {
  const result = await api.predictNextPrompt(input, {
    baseUrl: window.location.origin,
    replay: false,
    signal,
  });
  return signal.aborted ? null : readPromptSuggestionText(result.suggestion);
}

// Adapted from Orca native-chat-prompt-suggestion-accept.ts
// (MIT, desktop/third-party/orca-LICENSE.txt).
export function suggestionKey(event: {
  key: string;
  keyCode: number;
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  repeat: boolean;
  nativeEvent: { isComposing: boolean };
}) {
  if (
    event.repeat ||
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing ||
    event.keyCode === 229
  )
    return;
  if (event.key === "Tab" || event.key === "ArrowRight") return "accept";
  if (event.key === "Escape") return "dismiss";
}
