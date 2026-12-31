import type { GuideConceptSource, GuideLearningRequest, GuideTopic } from "@best/contracts";

export const sourceKey = (s: GuideConceptSource) => `${s.projectId}:${s.conversationId}:${s.taskId}:${s.guideId}:${s.step}`;

export function mergeConceptRequest(from: GuideTopic, into: GuideTopic): Extract<GuideLearningRequest, { op: "merge" }> | undefined {
  if (!from.conceptId || !into.conceptId || from.conceptId === into.conceptId) return undefined;
  const fromCount = from.sources?.length ?? 0;
  const intoCount = into.sources?.length ?? 0;
  if (fromCount < 1 || intoCount < 1) return undefined;
  return { op: "merge", projectId: from.projectId, from: from.conceptId, into: into.conceptId, fromCount, intoCount };
}

export function splitConceptRequest(topic: GuideTopic, source: GuideConceptSource, name: string): Extract<GuideLearningRequest, { op: "split" }> | undefined {
  const trimmed = name.trim();
  const count = topic.sources?.length ?? 0;
  if (!topic.conceptId || count < 2) return undefined;
  if (trimmed.length === 0 || trimmed.length > 120) return undefined;
  if (!topic.sources!.some((item) => sourceKey(item) === sourceKey(source))) return undefined;
  return {
    op: "split", projectId: source.projectId, conceptId: topic.conceptId, taskId: source.taskId,
    guideId: source.guideId, conversationId: source.conversationId, step: source.step, name: trimmed, count,
  };
}
