import type { CodeGuide, CodeGuidePosition } from "@best/contracts";

/** 选中模块：重置文件/批注并把视图切到 diff。 */
export function selectModule(
  position: CodeGuidePosition,
  step: number,
  file = 0,
  note = 0,
): CodeGuidePosition {
  return { ...position, step, file, note, mode: "diff", folded: undefined };
}

function toIndex(id: number, length: number): number {
  const index = id - 1;
  return Number.isInteger(index) && index >= 0 && index < length ? index : -1;
}

/** 将 architecture.edges[index] 的 1-based step/file/note 转为 0-based；任何越界返回 undefined。 */
export function edgeLocation(
  guide: CodeGuide,
  index: number,
): { step: number; file: number; note: number } | undefined {
  const edge = guide.architecture?.edges[index];
  if (!edge) return undefined;
  const step = toIndex(edge.from, guide.steps.length);
  if (step < 0) return undefined;
  const files = guide.steps[step]?.files ?? [];
  const file = toIndex(edge.file, files.length);
  if (file < 0) return undefined;
  const note = toIndex(edge.note, files[file]?.notes.length ?? 0);
  if (note < 0) return undefined;
  return { step, file, note };
}

/** 解析当前流程：有效 flow 否则 0；steps 保持顺序与重复且仅保留有效 1-based 模块并转 0-based。 */
export function resolveFlow(
  guide: CodeGuide,
  position: CodeGuidePosition,
): { index: number; steps: number[]; step: number } {
  const flows = guide.architecture?.flows ?? [];
  const index =
    typeof position.flow === "number" &&
    Number.isInteger(position.flow) &&
    position.flow >= 0 &&
    position.flow < flows.length
      ? position.flow
      : 0;
  const raw = flows[index]?.steps ?? [];
  const steps = raw
    .map((id) => toIndex(id, guide.steps.length))
    .filter((id) => id >= 0);
  const step =
    typeof position.step === "number" && steps.includes(position.step)
      ? position.step
      : (steps[0] ?? 0);
  return { index, steps, step };
}
