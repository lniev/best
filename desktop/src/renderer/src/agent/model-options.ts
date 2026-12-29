import type { LocalTask } from "@best/desktop-sdk";
import type { ModelChoice } from "./model-picker";

export type ModelOptions = Pick<LocalTask, "effort" | "fast">;

// Explicit draft choices, including a reset to default, win over history.
// Do not carry paid speed tiers or unsupported levels across model changes.
export function effectiveOptions(
  model: ModelChoice | undefined,
  turns: readonly LocalTask[],
  draft?: ModelOptions,
): ModelOptions {
  if (!model) return {};
  const last = turns.findLast(
    (t) => !t.compact && t.status !== "cancelled" && t.status !== "interrupted",
  );
  const selected = draft ?? (last?.modelId === model.id ? last : undefined);
  const { effort, fast } = selected ?? {};
  return {
    ...(effort && model.efforts?.includes(effort) && { effort }),
    ...(fast !== undefined && model.supportsFast && { fast }),
  };
}
