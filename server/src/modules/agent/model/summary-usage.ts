import { agentUsageSchema, type AgentUsage } from '@best/contracts';
import type { ModelReport } from './model.service.js';

const KEYS = ['input', 'output', 'total', 'cached', 'reasoning'] as const;

// The outer chat ledger expects exactly one report per visible model step.
// Don't report an unmeasured auxiliary request as a zero-cost call.
export class SummaryUsage {
  private readonly helpers: (AgentUsage | undefined)[] = [];

  constructor(private readonly report?: ModelReport) {}

  begin(): ModelReport {
    const index = this.helpers.push(undefined) - 1;
    return {
      usage: (value) => {
        this.helpers[index] = value;
      },
      imagesUnsupported: () => {},
    };
  }

  finish(): ModelReport | undefined {
    const outer = this.report;
    if (!outer || this.helpers.length === 0) return outer;
    const helpers = this.helpers.slice();
    return {
      usage: (value) => {
        if (!value) return outer.usage(undefined);
        // Summary calls contribute to spending, but their prompts are not
        // part of the context sent on the final, visible model request.
        const merged: Partial<AgentUsage> = { used: value.input };
        for (const key of KEYS) {
          let total = value[key];
          for (const helper of helpers) {
            const n = helper?.[key];
            if (n === undefined || total === undefined) {
              total = undefined;
              break;
            }
            total += n;
          }
          if (total !== undefined) merged[key] = total;
        }
        outer.usage(agentUsageSchema.safeParse(merged).data);
      },
      imagesUnsupported: () => outer.imagesUnsupported(),
    };
  }
}
