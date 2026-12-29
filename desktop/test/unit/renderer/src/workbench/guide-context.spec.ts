import { describe, expect, it } from "vitest";
import type { CodeGuideRequest, CodeGuideSummary, GuideOverview, GuideTopic } from "@best/contracts";
import type { LocalProject, LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import { resolveGuideSource, visibleGuideOverview } from "../../../../../src/renderer/src/workbench/guide-context";

const base: CodeGuideSummary = { id: "guide-a", title: "guide-a", steps: 2, files: 3 };
const dueGuide: CodeGuideSummary = { id: "guide-b", title: "guide-b", steps: 1, files: 1 };
const keep: LocalProject = { id: "p1", name: "one", kind: "folder", authorized: true, favorite: false, lastOpenedAt: 0 };
const other: LocalProject = { id: "p2", name: "two", kind: "folder", authorized: true, favorite: false, lastOpenedAt: 0 };
const task: LocalTask = {
  id: "task-1", conversationId: "conv-1", projectId: other.id, modelId: "m", agentId: "codex",
  prompt: "hi", createdAt: 0, status: "completed", events: [], changes: [],
  guideSummaries: [base, dueGuide],
};
const topic = (guide: CodeGuideSummary, status: GuideTopic["status"]): GuideTopic => ({
  projectId: task.projectId, conversationId: task.conversationId, taskId: task.id,
  guideId: guide.id, step: 0, concept: "concept", title: guide.title, status,
  reps: 0, occurrences: 1, path: "src/a.ts", line: 1, automatic: false, updatedAt: 1,
});
const keepTopic = topic(base, "learning");
const dueTopic = topic(dueGuide, "review");
const ref: CodeGuideRequest = {
  projectId: task.projectId, conversationId: task.conversationId, taskId: task.id, guideId: base.id,
};
const snap = (patch: Partial<LocalSnapshot> = {}): LocalSnapshot => ({
  userId: 1, revision: 0, agents: [], projects: [keep, other], tasks: [task], activeProjectId: keep.id, ...patch,
});

describe("guide-context", () => {
  it("按四个 ID 精确跨项目定位，任一字段变更、归档、撤权或非 completed 均不返回", () => {
    const state = snap();
    expect(resolveGuideSource(state, ref)).toEqual({ task, summary: base });
    expect(resolveGuideSource(state, { ...ref, projectId: keep.id })).toBeUndefined();
    expect(resolveGuideSource(state, { ...ref, conversationId: "conv-x" })).toBeUndefined();
    expect(resolveGuideSource(state, { ...ref, taskId: "task-x" })).toBeUndefined();
    expect(resolveGuideSource(state, { ...ref, guideId: "guide-x" })).toBeUndefined();
    expect(resolveGuideSource(snap({ archivedConversations: [{ conversationId: task.conversationId, projectId: task.projectId, title: "t", archivedAt: 1, count: 1 }] }), ref)).toBeUndefined();
    expect(resolveGuideSource(snap({ projects: [keep, { ...other, authorized: false }] }), ref)).toBeUndefined();
    expect(resolveGuideSource(snap({ tasks: [{ ...task, status: "running" }] }), ref)).toBeUndefined();
  });
  it("visibleGuideOverview 保留正常项，归档与撤权立即隐藏并更新 total/due，保留 settings", () => {
    const settings = { auto: "new", depth: "standard" } as const;
    const overview: GuideOverview = { settings, topics: [keepTopic, dueTopic], total: 2, due: 1 };
    const state = snap();
    expect(visibleGuideOverview(state, overview)).toBe(overview);
    expect(visibleGuideOverview(state, undefined)).toBeUndefined();
    const archived = snap({ archivedConversations: [{ conversationId: task.conversationId, projectId: task.projectId, title: "t", archivedAt: 1, count: 1 }] });
    const hidden = visibleGuideOverview(archived, overview);
    expect(hidden).toEqual({ settings, topics: [], total: 0, due: 0 });
    expect(hidden?.settings).toBe(settings);
    const revoked = snap({ projects: [keep, { ...other, authorized: false }] });
    expect(visibleGuideOverview(revoked, overview)).toEqual({ settings, topics: [], total: 0, due: 0 });
  });
});
