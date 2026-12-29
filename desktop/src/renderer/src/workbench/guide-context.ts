import { createContext } from "react";
import type {
  CodeGuidePosition,
  CodeGuideRequest,
  CodeGuideSummary,
  GuideOverview,
  LocalSnapshot,
  LocalTask,
} from "@best/contracts";

export const GuideContext = createContext<
  | ((
      task: LocalTask,
      guide: CodeGuideSummary,
      jump?: Partial<CodeGuidePosition>,
    ) => void)
  | null
>(null);

type GuideRef = Pick<CodeGuideRequest, "projectId" | "conversationId" | "taskId" | "guideId">;

const guideScope = (snapshot: LocalSnapshot) => ({
  projects: new Set(snapshot.projects.filter((p) => p.authorized).map((p) => p.id)),
  archived: new Set((snapshot.archivedConversations ?? []).map((c) => c.conversationId)),
  tasks: new Map(snapshot.tasks.map((t) => [`${t.projectId}:${t.conversationId}:${t.id}`, t])),
});

const visibleGuide = (scope: ReturnType<typeof guideScope>, ref: GuideRef) => {
  const task = scope.tasks.get(`${ref.projectId}:${ref.conversationId}:${ref.taskId}`);
  if (!task || task.status !== "completed" || !scope.projects.has(ref.projectId) || scope.archived.has(ref.conversationId)) return undefined;
  const summary = task.guideSummaries?.find((guide) => guide.id === ref.guideId);
  return summary ? { task, summary } : undefined;
};

export const resolveGuideSource = (
  snapshot: LocalSnapshot,
  ref: CodeGuideRequest,
): { task: LocalTask; summary: CodeGuideSummary } | undefined => {
  const found = visibleGuide(guideScope(snapshot), ref);
  return found ? { task: found.task, summary: found.summary } : undefined;
};

export const visibleGuideOverview = (
  snapshot: LocalSnapshot,
  overview: GuideOverview | undefined,
): GuideOverview | undefined => {
  if (!overview) return overview;
  const scope = guideScope(snapshot);
  let changed = false;
  // 每个知识点的全部来源都需逐项校验：来源被归档或撤权后，即使知识点主来源仍有效也不再暴露。
  const topics = overview.topics.flatMap((topic) => {
    if (visibleGuide(scope, topic) === undefined) {
      changed = true;
      return [];
    }
    if (!topic.sources) return [topic];
    const sources = topic.sources.filter((source) => visibleGuide(scope, source) !== undefined);
    if (sources.length === topic.sources.length) return [topic];
    changed = true;
    return [{ ...topic, sources }];
  });
  if (!changed) return overview;
  return {
    ...overview,
    topics,
    total: topics.length,
    due: topics.filter((topic) => topic.status === "review").length,
  };
};
