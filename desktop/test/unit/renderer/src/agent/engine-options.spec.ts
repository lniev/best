import { it, expect } from "vitest";
import { LOCAL_PROFILE_ID } from "../../../../../src/shared/local-profile";
import {
  canStart,
  defaultChat,
  agentLabel,
  modelLabel,
} from "../../../../../src/renderer/src/agent/engine-options";
import {
  restoreSelection,
  resolveSelection,
} from "../../../../../src/renderer/src/agent/selection";
import type { LocalAgentInfo, LocalSnapshot } from "@best/desktop-sdk";

const makeAgent = (overrides: Partial<LocalAgentInfo>): LocalAgentInfo => ({
  id: "codex",
  name: "Agent",
  available: true,
  resume: true,
  enabled: true,
  models: [{ id: "default", name: "default" }],
  ...overrides,
});

const snapshot: LocalSnapshot = {
  userId: 1,
  revision: 1,
  defaultAgentId: "best-local",
  agents: [
    makeAgent({ id: "best-local", name: "Best Local" }),
    makeAgent({ id: "claude", name: "Claude", enabled: false }),
    makeAgent({ id: "codex", name: "Codex" }),
  ],
  projects: [
    {
      id: "p",
      name: "demo",
      kind: "folder",
      authorized: true,
      favorite: false,
      lastOpenedAt: 0,
    },
  ],
  tasks: [
    {
      id: "t",
      projectId: "p",
      conversationId: "h",
      agentId: "best-local",
      modelId: "private-model-id",
      status: "completed",
      events: [],
      changes: [],
      createdAt: 1,
      prompt: "history",
    },
  ],
  activeProjectId: "p",
  activeConversationId: "h",
};

it("canStart rejects stale best-local and disabled agents", () => {
  const stale = snapshot.agents.find((agent) => agent.id === "best-local");
  const disabled = snapshot.agents.find((agent) => agent.id === "claude");
  const enabled = snapshot.agents.find((agent) => agent.id === "codex");
  expect(stale && canStart(stale)).toBe(false);
  expect(disabled && canStart(disabled)).toBe(false);
  expect(enabled && canStart(enabled)).toBe(true);
});

it("defaultChat resolves old best-local to codex", () => {
  expect(defaultChat(snapshot)).toBe("codex");
});

it("defaultChat returns undefined when no enabled fallback", () => {
  const legacyOnly: Pick<LocalSnapshot, "defaultAgentId" | "agents"> = {
    defaultAgentId: "best-local",
    agents: [
      makeAgent({ id: "best-local" }),
      makeAgent({ id: "claude", enabled: false }),
    ],
  };
  expect(defaultChat(legacyOnly)).toBeUndefined();
});

it("defaultChat retains undefined", () => {
  expect(
    defaultChat({ defaultAgentId: undefined, agents: snapshot.agents }),
  ).toBeUndefined();
});

it("defaultChat retains legitimate cloud", () => {
  expect(
    defaultChat({ defaultAgentId: "cloud", agents: snapshot.agents }),
  ).toBe("cloud");
});

it("prefers enabled local agents in the device profile without mutating saved defaults", () => {
  const local = { ...snapshot, userId: LOCAL_PROFILE_ID, defaultAgentId: "cloud" as const };
  expect(defaultChat(local)).toBe("codex");
  expect(local.defaultAgentId).toBe("cloud");
  expect(defaultChat({ ...local, agents: [] })).toBeUndefined();
  const agents = [...local.agents, makeAgent({ id: "kimi" })];
  expect(defaultChat({ ...local, agents, defaultAgentId: "kimi" })).toBe("kimi");
  expect(defaultChat({ ...local, agents, defaultAgentId: "claude" })).toBe("codex");
});

it("restoreSelection preserves old history", () => {
  const selection = restoreSelection(snapshot);
  expect(selection.agentId).toBe("best-local");
});

it("resolveSelection keeps retired history read-only", () => {
  const selection = restoreSelection(snapshot);
  const resolved = resolveSelection(snapshot, selection);
  expect(resolved.first?.id).toBe("t");
  expect(resolved.historyOnly).toBe(true);
  expect(resolved.agent).toBeUndefined();
  expect(resolved.models).toEqual([]);
  expect(resolved.model).toBeUndefined();
  expect(resolved.unavailable).toContain("已下线");
});

it("best-local 且缺少会话记录时保留只读历史", () => {
  for (const agents of [
    snapshot.agents,
    snapshot.agents.filter((a) => a.id !== "best-local"),
  ]) {
    const state = { ...snapshot, agents };
    const active = restoreSelection(state);
    const result = resolveSelection(state, {
      ...active,
      agentId: "codex",
      modelId: "default",
    });
    expect(result.first).toBe(snapshot.tasks[0]);
    expect(result.agent).toBeUndefined();
    expect(result.model).toBeUndefined();
    expect(result.historyOnly).toBe(true);
  }
});

it("未知 Agent 的历史会话回退为只读历史", () => {
  const state = {
    ...snapshot,
    tasks: snapshot.tasks.map((t) => ({ ...t, agentId: "gemini" as const })),
  };
  const result = resolveSelection(state, restoreSelection(state));
  expect(result.historyOnly).toBe(true);
  expect(result.agent).toBeUndefined();
  expect(result.model).toBeUndefined();
});

it("labels cover special ids and fallbacks", () => {
  expect(agentLabel("best-local")).toBe("Everon Local");
  expect(agentLabel("cloud")).toBe("Everon Cloud");
  expect(agentLabel("codex", "Codex")).toBe("Codex");
  expect(agentLabel("codex")).toBe("codex");
  expect(agentLabel(undefined)).toBe("Agent");

  expect(modelLabel("best-local", "private-model-id", [])).toBe("历史平台模型");
  expect(modelLabel("codex", "default", [])).toBe("默认");
  expect(modelLabel("codex", "m1", [{ id: "m1", name: "模型一" }])).toBe(
    "模型一",
  );
  expect(modelLabel("codex", "raw-id", [])).toBe("raw-id");
});

it("新草稿使用默认引擎和模型", () => {
  const draft = restoreSelection({
    ...snapshot,
    activeConversationId: undefined,
  });
  const resolved = resolveSelection(snapshot, draft);
  expect(resolved.agent?.id).toBe("codex");
  expect(resolved.model?.id).toBe("default");
});
