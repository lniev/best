import { codeGuideSchema, type CodeGuide, type GuideOverview, type GuideTopic } from "@best/contracts";
import { Rating, createEmptyCard, fsrs, type Card } from "ts-fsrs";
import { conceptRelations } from "./concept-model";
import { topicStatus } from "./knowledge-model";
import type { LearningSession } from "./use-learning";

// Only a guide snapshot can supply the source. A path in an attachment is
// never resolved against a project. Imported evidence has no host attestation.
export function readGuideDocument(text: string): CodeGuide | undefined {
  if (text.length > 32768) return;
  try {
    const result = codeGuideSchema.safeParse(JSON.parse(text.replace(/^\uFEFF/, "")));
    if (!result.success) return;
    const { id, title, summary, steps, architecture } = result.data;
    for (const step of steps) {
      const lesson = step.lesson;
      if (lesson && !step.files[lesson.file - 1]?.notes[lesson.note - 1]) return;
      for (const file of step.files) {
        const lines = file.code.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
        const last = file.startLine + lines.length - 1;
        if (!file.code || !Number.isSafeInteger(last) || file.notes.some(note =>
          note.line < file.startLine || note.line > last ||
          (note.endLine !== undefined && (note.endLine < note.line || note.endLine > last)))) return;
      }
    }
    if (architecture) {
      for (const edge of architecture.edges) {
        if (!steps[edge.to - 1] || !steps[edge.from - 1]?.files[edge.file - 1]?.notes[edge.note - 1]) return;
        edge.verified = false;
      }
      for (const flow of architecture.flows) {
        if (flow.steps.some((id, i) => !steps[id - 1] || (i > 0 &&
          !architecture.edges.some(edge => edge.from === flow.steps[i - 1] && edge.to === id)))) return;
      }
    }
    return { id, title, summary, steps, architecture };
  } catch {
    return;
  }
}

const scheduler = fsrs({ enable_fuzz: false });
const grades = { again: Rating.Again, hard: Rating.Hard, good: Rating.Good, easy: Rating.Easy } as const;

// File previews and the design lab never join an account's global map.
// The document's ID only groups its own in-memory rows inside this instance.
export function documentLearning(guide: CodeGuide, now: number) {
  const binding = { guideId: guide.id, projectId: guide.id, taskId: guide.id, conversationId: guide.id };
  const cards = new Map<number, Card>();
  const topics = guide.steps.map((step, index): GuideTopic => {
    const file = step.files[(step.lesson?.file ?? 1) - 1];
    const line = file.notes[(step.lesson?.note ?? 1) - 1].line;
    const name = step.lesson?.concept ?? step.title;
    const source = { ...binding, step: index, title: guide.title, line, path: file.path };
    const known = guide.progress?.known?.includes(index);
    const due = guide.progress?.revisit?.includes(index);
    return {
      ...source, sources: [{ ...source, name }], definition: step.definition,
      concept: name, occurrences: 1, reps: 0, automatic: false, updatedAt: now,
      status: due ? "review" : known ? "known" : "new",
      ...(due ? { due: now } : {}),
    };
  });
  let overview: GuideOverview = {
    settings: { auto: "off", depth: "adaptive" }, topics, total: topics.length,
    due: topics.filter(topic => topic.status === "review").length,
  };
  const rate = (request: Parameters<LearningSession["rate"]>[0], time: number) => {
    const { step, grade, guideId, expectedReview } = request;
    const row = overview.topics[step];
    if (!row || guideId !== binding.guideId || request.projectId !== binding.projectId ||
        request.taskId !== binding.taskId || request.conversationId !== binding.conversationId ||
        (row.reviewedAt ?? 0) !== expectedReview) return;
    const reviewedAt = Math.max(time, expectedReview + 1);
    const card = scheduler.next(cards.get(step) ?? createEmptyCard(reviewedAt), new Date(reviewedAt), grades[grade]).card;
    cards.set(step, card);
    const next: GuideTopic = {
      ...row, updatedAt: reviewedAt, reviewedAt, grade, reps: card.reps, due: card.due.getTime(),
      status: grade === "good" || grade === "easy" ? "known" : "learning",
    };
    const topics = overview.topics.map(topic => topic === row ? next : topic);
    overview = { ...overview, topics, due: topics.filter(topic => topicStatus(topic, reviewedAt) === "review").length };
    return overview;
  };
  return { binding, initial: overview, rate };
}

export const documentPrerequisites: LearningSession["prerequisitePlan"] = (overview, targets) => {
  const known = new Set<string>();
  const gaps = new Set<string>();
  for (const target of targets) {
    for (const { kind, topic, name } of conceptRelations(overview.topics, target)) {
      if (kind !== "prerequisite") continue;
      (topic && topicStatus(topic, Date.now()) === "known" ? known : gaps).add(name);
    }
  }
  return { known: [...known], gaps: [...gaps] };
};
