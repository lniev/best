import type {
  AgentHistory,
  AgentInput,
} from '../../../../../src/modules/agent/runtime/deep-agent.service.js';

// The existing runtime fixtures have no database. Preserve their verified
// plain pairing check only; business calls require a separate fixture.
export function plainHistory(current: () => AgentInput): AgentHistory {
  return {
    async refresh() {},
    async recordCall() {
      throw new Error('Unexpected business call');
    },
    async restore(turns) {
      const input = current();
      if (!turns) {
        const history = await input.loadHistory();
        if (
          history.length % 2 ||
          history.some(
            (item, i) => item.role !== (i % 2 ? 'assistant' : 'user'),
          )
        )
          throw new Error('Invalid history');
        return history
          .filter((_, i) => i % 2 === 0)
          .map(({ content }, i) => ({
            assistantId: 'bootstrap-' + i,
            question: content,
            answer: history[i * 2 + 1].content,
            callIds: [],
          }));
      }
      return turns.map((turn) => ({ ...turn, callIds: [] }));
    },
  };
}
