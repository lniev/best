import assert from "node:assert/strict";
import { test } from "node:test";
import { readPromptSuggestionText } from "@best/contracts";
import {
  suggestionKey,
  localExchange,
  nativePrompt,
  parseSettings,
  predictionModelId,
  usesNativePrediction,
} from "../../../../src/chat/_lib/prompt-suggestions";

test("new accounts prefer native suggestions and select the designated Flash model for other chats", () => {
  const settings = parseSettings("");
  assert.deepEqual(settings, {
    enabled: true,
    model: "deepseek-flash",
    preferNative: true,
  });
  for (const agent of ["codex", "claude"])
    assert.equal(usesNativePrediction(settings, agent), true);
  for (const agent of ["kimi", "dsh", undefined])
    assert.equal(usesNativePrediction(settings, agent), false);
  const other = {
    id: crypto.randomUUID(),
    name: "DeepSeek Flash",
    isDefault: true,
  };
  const flash = {
    id: crypto.randomUUID(),
    name: "Renamed",
    isDefault: false,
    isPredictionDefault: true,
  };
  assert.equal(predictionModelId(settings.model, [other, flash]), flash.id);
  assert.equal(predictionModelId(settings.model, [other]), undefined);
  assert.equal(predictionModelId(settings.model), undefined);
});
test("account choices survive the default change and invalid settings stay disabled", () => {
  const id = crypto.randomUUID();
  for (const saved of [
    { enabled: false, model: "native", preferNative: true },
    { enabled: true, model: id, preferNative: false },
    { enabled: false, model: "deepseek-flash", preferNative: true },
    { enabled: true, model: "native", preferNative: true },
  ]) {
    const settings = parseSettings(JSON.stringify(saved));
    assert.deepEqual(settings, saved);
    assert.equal(
      usesNativePrediction(settings, "codex"),
      saved.enabled && saved.preferNative,
    );
  }
  assert.equal(parseSettings(null).enabled, false);
  assert.equal(parseSettings("broken").enabled, false);
});
test("ghost text respects keyboard modifiers, IME and separate submission", () => {
  const event = {
    key: "Tab",
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    keyCode: 9,
    repeat: false,
    nativeEvent: { isComposing: false },
  };
  assert.equal(suggestionKey(event), "accept");
  assert.equal(suggestionKey({ ...event, key: "ArrowRight" }), "accept");
  assert.equal(suggestionKey({ ...event, key: "Escape" }), "dismiss");
  for (const override of [
    { key: "Enter" },
    { repeat: true },
    { keyCode: 229 },
    { shiftKey: true },
    { nativeEvent: { isComposing: true } },
  ])
    assert.equal(suggestionKey({ ...event, ...override }), undefined);
});
test("explicit model selection allows bounded text only", () => {
  const input = localExchange(
    {
      id: "a",
      conversationId: "b",
      projectId: "p",
      modelId: "default",
      prompt: "p".repeat(2400),
      agentId: "kimi",
      createdAt: 1,
      changes: [],
      status: "completed",
      events: [
        { kind: "answer", seq: 1, text: "a".repeat(2800) },
        { kind: "output", seq: 2, text: "private tool data" },
        { kind: "answer", seq: 3, text: "z" },
      ],
    },
    "id",
  );
  assert.deepEqual(input, {
    source: "local",
    modelId: "id",
    prompt: "p".repeat(1200),
    answer: "a".repeat(2399) + "z",
  });
  assert.equal(parseSettings('{"enabled":true,"model":"typo"}').enabled, false);
  for (const value of [
    null,
    "NO_PREDICTION",
    '{"suggestion":null}',
    "/run",
    "multi\nline",
    "a".repeat(181),
  ])
    assert.equal(readPromptSuggestionText(value), null);
});
test("typing cancels the native sample and a late result is discarded", async () => {
  const controller = new AbortController();
  const calls: string[] = [];
  const pending = Promise.withResolvers<string>();
  const output = nativePrompt(
    async (r) => {
      calls.push(r.op);
      return r.op === "read" ? pending.promise : null;
    },
    1,
    "id",
    controller.signal,
  );
  controller.abort();
  pending.resolve("late");
  assert.deepEqual(calls, ["read", "cancel"]);
  assert.equal(await output, null);
});
