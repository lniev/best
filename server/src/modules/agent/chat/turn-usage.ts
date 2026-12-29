import { agentUsageSchema, type AgentUsage } from '@best/contracts';
import { modelWindow } from '../model/context-window.js';
import type { ModelReference } from '../model/model.service.js';

export function turnUsage(
  steps: readonly AgentUsage[],
  reference: ModelReference,
  modelMs?: number,
  children: readonly AgentUsage[] = [],
): AgentUsage | undefined {
  const last = steps.at(-1);
  if (!last) return;
  const total: AgentUsage = {
    input: 0,
    output: 0,
    total: 0,
    cached: 0,
    reasoning: 0,
    scope: 'turn',
  };
  for (const step of [...steps, ...children]) {
    total.input += step.input;
    total.output += step.output;
    total.total += step.total;
    for (const key of ['cached', 'reasoning'] as const) {
      if (total[key] !== undefined && step[key] !== undefined)
        total[key] += step[key];
      else delete total[key];
    }
  }

  // Compare the last provider prompt (after any summary) to our configured
  // window. The provider does not report its actual remaining capacity.
  const used = last.used ?? last.input;
  if (used > 0) {
    total.used = used;
    total.window = modelWindow(reference);
    total.estimated = true;
  }
  const output = steps.reduce((sum, step) => sum + step.output, 0);
  if (modelMs && modelMs > 0 && output > 0) {
    const speed = (output * 1000) / modelMs;
    if (Number.isFinite(speed) && speed > 0) total.tokensPerSecond = speed;
  }
  return agentUsageSchema.safeParse(total).data;
}
