import type { GuideLearningRequest, GuideOverview, GuideTopic } from "@best/contracts";

// The UI only receives the current scope and operations. The host owns
// persistence, concurrency, and any access to a project or conversation.
export interface LearningSession {
  overview?: GuideOverview;
  pending: boolean;
  error?: string;
  refresh(): void;
  rate(request: Extract<GuideLearningRequest, { op: "rate" }>): Promise<GuideOverview | undefined>;
  prerequisitePlan(overview: GuideOverview, targets: readonly GuideTopic[]): { known: string[]; gaps: string[] };
}
