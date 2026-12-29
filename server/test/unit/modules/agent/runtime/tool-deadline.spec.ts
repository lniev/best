import { toolDeadline } from '../../../../../src/modules/agent/runtime/tool-deadline.js';

describe('MCP approval deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  it('charges the same work clock before, between and after two decisions', () => {
    const clock = toolDeadline(new AbortController().signal, true);
    vi.advanceTimersByTime(2600);
    clock.waiting('invoke', true);
    vi.advanceTimersByTime(25000);
    clock.waiting('invoke', false);
    vi.advanceTimersByTime(6000);
    clock.waiting('release', true);
    vi.advanceTimersByTime(25000);
    clock.waiting('release', false);
    vi.advanceTimersByTime(51_399);
    expect(clock.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(clock.signal.aborted).toBe(true);
    clock.close();
  });
  it.each(['invoke', 'release'] as const)(
    'bounds %s independently at 30 seconds',
    (phase) => {
      const clock = toolDeadline(new AbortController().signal, true);
      if (phase === 'release') {
        clock.waiting('invoke', true);
        clock.waiting('invoke', false);
      }
      clock.waiting(phase, true);
      vi.advanceTimersByTime(30000);
      expect(clock.signal.aborted).toBe(true);
      clock.close();
    },
  );
  it('cannot pause a parent or reuse a human wait', () => {
    const parent = new AbortController();
    const clock = toolDeadline(parent.signal, true);
    clock.waiting('invoke', true);
    parent.abort();
    expect(() => clock.waiting('invoke', false)).toThrow();
    clock.close();
    const second = toolDeadline(new AbortController().signal, true);
    second.waiting('invoke', true);
    second.waiting('invoke', false);
    expect(() => second.waiting('invoke', true)).toThrow();
    second.close();
  });
  it('never extends the ordinary tool timeout', () => {
    const clock = toolDeadline(new AbortController().signal, false);
    vi.advanceTimersByTime(60_000);
    expect(clock.signal.aborted).toBe(true);
    clock.close();
  });
});
