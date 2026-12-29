import {
  createActivitySource,
  type ActivityEvent,
} from '../../../../../src/modules/agent/runtime/tool-activity.js';

const details = {
  kind: 'mcp',
  name: 'Convert',
  service: 'Units',
  connection: 'remote',
  inputCount: 2,
} as const;

describe('per-attempt tool activity channel', () => {
  it('publishes TODO snapshots only via validated, single-use framework activity tickets', async () => {
    const source = createActivitySource();
    const events: ActivityEvent[] = [];
    const refresh = vi.fn(async () => {});
    const start = source.bind((chunk) => {
      expect(JSON.stringify(chunk)).not.toContain('校验结果');
      const notification = source.take(chunk)!;
      expect(source.take(chunk)).toBeUndefined();
      events.push(notification.event);
      notification.acknowledge();
    }, new AbortController().signal);
    const name = '更新任务清单';
    await expect(start({ kind: 'tool', name }, refresh)).rejects.toThrow();
    const activity = await start({ kind: 'todo-list', name }, refresh);
    await expect(
      activity.finish({ status: 'completed', todos: [{ status: 'pending', content: 'secret=private' }] }),
    ).rejects.toThrow();
    await activity.finish({ status: 'completed', todos: [{ status: 'in_progress', content: '校验结果' }] });
    expect(events.map(({ part }) => part.data.status)).toEqual(['running', 'completed']);
    expect(events[1].part).toMatchObject({
      id: activity.id,
      data: { kind: 'todo-list', todos: [{ status: 'in_progress', content: '校验结果' }] },
    });
  });

  it('accepts one-use tickets only and keeps simultaneous invocations distinct when the second finishes first', async () => {
    const source = createActivitySource();
    const other = createActivitySource();
    const events: ActivityEvent[] = [];
    const signal = new AbortController().signal;
    const refresh = vi.fn(async () => {});
    const start = source.bind((chunk) => {
      expect(JSON.stringify(chunk)).not.toMatch(
        /Convert|Units|data-activity|refresh/,
      );
      expect(other.take(chunk)).toBeUndefined();
      const notification = source.take(chunk)!;
      expect(source.take(chunk)).toBeUndefined();
      events.push(notification.event);
      notification.acknowledge();
    }, signal);
    expect(
      source.take({ type: 'activity', ticket: 'forged', part: details }),
    ).toBeUndefined();
    const [a, b] = await Promise.all([
      start(details, refresh, 'pending'),
      start({ ...details, connection: 'local' }, refresh, 'pending'),
    ]);
    expect(a.id).not.toEqual(b.id);
    await a.running();
    await b.finish({ status: 'denied' });
    await a.finish({ status: 'completed', resultBytes: 13 });
    await expect(b.running()).rejects.toThrow();
    expect(events.map((e) => [e.part.id, e.part.data.status])).toEqual([
      [a.id, 'pending'],
      [b.id, 'pending'],
      [a.id, 'running'],
      [b.id, 'denied'],
      [a.id, 'completed'],
    ]);
    for (const e of events) {
      expect(e.refresh).toBe(refresh);
      expect(e.signal).toBe(signal);
    }
  });
  it('rejects extra private fields, discards an interrupted notification and never resumes a cancelled operation', async () => {
    const source = createActivitySource();
    const controller = new AbortController();
    const send = vi.fn<(chunk: unknown) => void>();
    const start = source.bind(send, controller.signal);
    const invalid = { ...details, arguments: { synthetic: 1 } };
    await expect(start(invalid, async () => {})).rejects.toThrow(
      'Invalid tool activity',
    );
    expect(send).not.toHaveBeenCalled();
    const waiting = start(details, async () => {});
    expect(send).toHaveBeenCalledOnce();
    controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(source.take(send.mock.calls[0][0])).toBeUndefined();
  });
});
