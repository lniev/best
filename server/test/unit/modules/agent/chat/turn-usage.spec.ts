import { turnUsage } from '../../../../../src/modules/agent/chat/turn-usage.js';

const model = {
  id: '00000000-0000-4000-8000-000000000001',
  providerId: 'fixture',
  modelKey: 'synthetic-chat',
  maxOutputTokens: 1024,
};

describe('turnUsage', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('counts all model steps but measures only the final prompt after compression', () => {
    vi.stubEnv('BEST_MODEL_CONTEXT_WINDOWS_JSON', '{"fixture/synthetic-chat":8192}');
    expect(
      turnUsage(
        [
          { input: 7000, output: 40, total: 7040, cached: 2, reasoning: 1 },
          { input: 3100, output: 10, total: 3110, used: 2000, cached: 1 },
        ],
        model,
        2000,
      ),
    ).toEqual({
      input: 10100,
      output: 50,
      total: 10150,
      scope: 'turn',
      cached: 3,
      used: 2000,
      window: 8192,
      estimated: true,
      tokensPerSecond: 25,
    });
  });

  it('omits absent measurements and never invents a speed for zero duration', () => {
    expect(turnUsage([], model, 0)).toBeUndefined();
    const value = { input: 0, output: 1, total: 1 };
    for (const ms of [undefined, 0, -1, Infinity, NaN]) {
      expect(turnUsage([value], model, ms)).toEqual({ ...value, scope: 'turn' });
    }
  });
});
