// Adapted from Orca 1.4.214 effort-level-order.ts and native-chat-effort-levels.ts.
// MIT, see desktop/third-party/orca-LICENSE.txt.

export type ModelChoice = {
  id: string;
  name: string;
  efforts?: readonly string[];
  effortLabels?: readonly { value: string; label: string }[];
  defaultEffort?: string;
  supportsFast?: boolean;
};

const EFFORT_RANK: ReadonlyMap<string, number> = new Map([
  ["none", 0],
  ["off", 0],
  ["minimal", 1],
  ["low", 2],
  ["medium", 3],
  ["high", 4],
  ["xhigh", 5],
  ["max", 6],
  ["ultra", 7],
]);

const effortRank = (value: string): number | undefined =>
  EFFORT_RANK.get(value.toLowerCase());

const isDefaultEffort = (value: string): boolean =>
  value.toLowerCase() === "default";

/** Display order only: agents may report levels highest-first. Unranked entries other than
 *  `default` keep their slots; `default` is not a strength, so it is placed last. */
export function orderEffortLevels<T extends { value: string }>(
  choices: readonly T[],
): T[] {
  const levels = choices.filter((choice) => !isDefaultEffort(choice.value));
  const ranked = levels
    .filter((choice) => effortRank(choice.value) !== undefined)
    .sort((a, b) => effortRank(a.value)! - effortRank(b.value)!);
  let next = 0;
  return [
    ...levels.map((choice) =>
      effortRank(choice.value) === undefined ? choice : ranked[next++]!,
    ),
    ...choices.filter((choice) => isDefaultEffort(choice.value)),
  ];
}

const labels = new Map<string, string>([
  ["default", "默认"],
  ["off", "关闭"],
  ["none", "关闭"],
  ["on", "开启"],
  ["minimal", "最低"],
  ["low", "低"],
  ["medium", "中"],
  ["high", "高"],
  ["xhigh", "极高"],
  ["max", "最高"],
  ["ultra", "超高"],
]);

export function effortLabel(value: string, model?: ModelChoice): string {
  return (
    labels.get(value.toLowerCase()) ??
    model?.effortLabels?.find((choice) => choice.value === value)?.label ??
    value
  );
}

// The leading stop clears the override. Keep it distinct from e.g. an
// explicit "high" even when the provider's current default is also "high".
export function effortSliderLevels(model?: ModelChoice, includeDefault = true) {
  const values = [...new Set(model?.efforts)].filter(
    (value) =>
      !isDefaultEffort(value) && value !== "arguments" && value !== "ultracode",
  );
  if (!values.length) return [];
  const ordered = orderEffortLevels(
    values.map((value) => ({ value, label: effortLabel(value, model) })),
  );
  // Managed models expose explicit choices only. A synthetic default
  // would be a second way to disable reasoning, or an invalid option.
  return includeDefault ? [{ value: "default", label: "默认" }, ...ordered] : ordered;
}
