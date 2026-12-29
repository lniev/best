import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import { edgeLocation } from "./architecture-state";

type Edge = NonNullable<CodeGuide["architecture"]>["edges"][number];

export type Hop = {
  index: number;
  from: number;
  to: number;
  edge?: Edge;
  target?: { step: number; file: number; note: number };
};

const MAX_QUESTION = 2400;

function toIndex(id: number, length: number): number {
  const index = id - 1;
  return Number.isInteger(index) && index >= 0 && index < length ? index : -1;
}

/** 按流程推导跳：任何无效模块编号直接返回[]；唯一同向边才取证据；缺 target 时不给 edge。 */
export function traceHops(guide: CodeGuide, flow: number): Hop[] {
  const raw = guide.architecture?.flows[flow]?.steps ?? [];
  const steps = raw.map((id) => toIndex(id, guide.steps.length));
  if (steps.some((id) => id < 0)) return [];
  const edges = guide.architecture?.edges ?? [];
  const hops: Hop[] = [];
  for (let i = 0; i < steps.length - 1; i += 1) {
    const from = steps[i];
    const to = steps[i + 1];
    const hop: Hop = { index: i, from, to };
    const candidates = edges
      .map((edge, edgeIndex) => ({ edge, edgeIndex }))
      .filter(({ edge }) => edge.from - 1 === from && edge.to - 1 === to);
    if (candidates.length === 1) {
      const { edge, edgeIndex } = candidates[0];
      const location = edgeLocation(guide, edgeIndex);
      if (location) {
        hop.edge = edge;
        hop.target = location;
      }
    }
    hops.push(hop);
  }
  return hops;
}

/** 定位到 hop：只覆盖位置字段，保留 view/zoom/flow/hop 等其他字段。 */
export function tracePosition(
  position: CodeGuidePosition,
  flow: number,
  hop: Hop,
): CodeGuidePosition {
  return {
    ...position,
    flow,
    hop: hop.index,
    step: hop.target?.step ?? hop.from,
    file: hop.target?.file ?? 0,
    note: hop.target?.note ?? 0,
    line: undefined,
    folded: [],
    mode: "diff",
  };
}

/** 生成可直接询问 AI 的中文问题：首句为问句，随后证据路径行号、置信度、批注标题与可选字段。 */
export function traceQuestion(
  guide: CodeGuide,
  flow: number,
  hop: Hop,
): string {
  const flows = guide.architecture?.flows ?? [];
  const flowTitle = flows[flow]?.title ?? `流程 ${flow + 1}`;
  const fromTitle = guide.steps[hop.from]?.title ?? `步骤 ${hop.from + 1}`;
  const toTitle = guide.steps[hop.to]?.title ?? `步骤 ${hop.to + 1}`;
  const ask = `请用一个具体例子说明「${flowTitle}」第 ${hop.index + 1} 步 ${fromTitle} → ${toTitle} 传了什么、为什么这样处理，失败时有什么风险？请区分源码事实与推断。`;
  const edge = hop.edge;
  const target = hop.target;
  const file = target ? guide.steps[target.step]?.files[target.file] : undefined;
  const note = target && file ? file.notes[target.note] : undefined;
  if (!edge || !target || !file || !note) {
    return [ask, "这一步还没找到明确的源码位置，请先核对两个模块之间的调用关系。"].join("\n").slice(0, MAX_QUESTION);
  }
  const start = note.line;
  const end = note.endLine ?? start;
  const lines: string[] = [
    ask,
    `源码：${file.path}:${start}${end > start ? `-${end}` : ""}`,
    `置信度：${edge.verified ? "源码匹配" : "AI 推断"}`,
    `批注：${note.title}`,
    `调用说明：${edge.label}`,
  ];
  if (edge.symbol) lines.push(`符号：${edge.symbol}`);
  if (edge.data) lines.push(`数据：${edge.data}`);
  if (edge.result) lines.push(`结果：${edge.result}`);
  return lines.join("\n").slice(0, MAX_QUESTION);
}
