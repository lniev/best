import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudLease } from '../../../../../src/modules/agent/chat/cloud-lease.js';
import type {
  CloudJob,
  CloudJobStore,
} from '../../../../../src/modules/agent/chat/cloud-job-store.js';
import { CloudTurns } from '../../../../../src/modules/agent/chat/cloud-turns.js';
import type { McpChatContext } from '../../../../../src/modules/agent/tool/mcp-run.js';

function makeContext(
  overrides: Pick<Partial<McpChatContext>, 'lifecycle'> & {
    userId?: number;
    sessionId?: string;
    detach?: boolean;
    claim?: boolean;
  } = {},
): {
  context: McpChatContext;
  close: ReturnType<typeof vi.fn>;
  detach: ReturnType<typeof vi.fn>;
} {
  const close = vi.fn();
  const detach = vi.fn(() => overrides.detach ?? true);
  const lifecycle =
    overrides.lifecycle === undefined ? { detach, close } : overrides.lifecycle;
  const context: McpChatContext = {
    login: {
      userId: overrides.userId ?? 1,
      sessionId: overrides.sessionId ?? 's1',
    },
    signal: new AbortController().signal,
    lifecycle,
    ...(overrides.claim ? { claim: vi.fn() } : {}),
  };
  return { context, close, detach };
}

const login = { userId: 1, sessionId: 's1' };

const baseJob = {
  userId: 1,
  sessionId: 's1',
  conversationId: 'c1',
  ownerId: randomUUID(),
  deadlineAt: new Date(0),
  reference: { id: randomUUID() },
  previousAssistantId: null,
  phase: 'model',
  calls: 0,
  tokens: 0,
  bytes: 0,
  stopRequested: false,
  attempts: 0,
} as unknown as CloudJob;

describe('CloudTurns', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not register without authenticated lifecycle or claim contexts', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const upstream = new AbortController();
    const noLifecycle = turns.register(
      { login, signal: upstream.signal },
      'c1',
      id,
      upstream,
    );
    expect(noLifecycle.background).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);

    const { context, close } = makeContext({ claim: true });
    const claimed = turns.register(context, 'c1', id, upstream);
    expect(claimed.background).toBe(false);
    claimed.close();
    expect(close).not.toHaveBeenCalled();
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);
  });

  it('isolates by user, session, conversation and assistant', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const { context, detach } = makeContext();
    const upstream = new AbortController();
    const handle = turns.register(context, 'c1', id, upstream);

    expect(
      turns.control({ userId: 2, sessionId: 's1' }, 'c1', {
        assistantId: id,
        action: 'stop',
      }),
    ).toBe(false);
    expect(
      turns.control({ userId: 1, sessionId: 's2' }, 'c1', {
        assistantId: id,
        action: 'stop',
      }),
    ).toBe(false);
    expect(
      turns.control(login, 'c2', { assistantId: id, action: 'stop' }),
    ).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: randomUUID(), action: 'stop' }),
    ).toBe(false);
    expect(
      turns.control({ userId: 2, sessionId: 's1' }, 'c1', {
        assistantId: id,
        action: 'background',
      }),
    ).toBe(false);
    expect(detach).not.toHaveBeenCalled();
    expect(handle.background).toBe(false);
    expect(upstream.signal.aborted).toBe(false);

    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(true);
    expect(handle.background).toBe(true);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('detaches once and is idempotent for repeated background requests', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const { context, detach } = makeContext();
    const handle = turns.register(context, 'c1', id, new AbortController());

    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(true);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(true);
    expect(detach).toHaveBeenCalledTimes(1);
    expect(handle.background).toBe(true);
  });

  it('does not mark background when detach fails', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const { context, detach } = makeContext({ detach: false });
    const handle = turns.register(context, 'c1', id, new AbortController());

    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(false);
    expect(handle.background).toBe(false);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('deduplicates registration by assistantId and closes idempotently', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const first = makeContext();
    const second = makeContext();
    const upstream = new AbortController();
    const handle = turns.register(first.context, 'c1', id, upstream);
    const duplicate = turns.register(second.context, 'c1', id, upstream);
    expect(duplicate.background).toBe(false);
    duplicate.close();
    expect(second.close).not.toHaveBeenCalled();

    handle.close();
    handle.close();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);
    expect(upstream.signal.aborted).toBe(false);
  });

  it('stops an active turn and rejects revoking background or further control', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const { context, close, detach } = makeContext();
    const upstream = new AbortController();
    const handle = turns.register(context, 'c1', id, upstream);

    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(true);
    expect(upstream.signal.aborted).toBe(true);
    expect(handle.background).toBe(false);
    expect(detach).not.toHaveBeenCalled();

    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);
    expect(detach).not.toHaveBeenCalled();
    expect(handle.background).toBe(false);

    handle.close();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('cleans up lifecycle only for its own registration', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const first = makeContext();
    const handle = turns.register(
      first.context,
      'c1',
      id,
      new AbortController(),
    );

    handle.close();
    expect(first.close).toHaveBeenCalledTimes(1);

    const second = makeContext();
    const secondHandle = turns.register(
      second.context,
      'c1',
      id,
      new AbortController(),
    );
    handle.close();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(true);
    secondHandle.close();
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  it('limits a user to three concurrent background turns per user and never leaks data', () => {
    const turns = new CloudTurns();
    const ids = Array.from({ length: 4 }, () => randomUUID());
    const handles = ids.map((id) =>
      turns.register(makeContext().context, 'c1', id, new AbortController()),
    );
    for (const id of ids.slice(0, 3)) {
      const result = turns.control(login, 'c1', {
        assistantId: id,
        action: 'background',
      });
      expect(result).toBe(true);
    }
    const fourth = turns.control(login, 'c1', {
      assistantId: ids[3],
      action: 'background',
    });
    expect(fourth).toBe(false);
    expect(handles[3].background).toBe(false);

    // another user is not affected
    const other = makeContext({ userId: 2, sessionId: 's2' });
    const otherId = randomUUID();
    turns.register(other.context, 'c2', otherId, new AbortController());
    expect(
      turns.control({ userId: 2, sessionId: 's2' }, 'c2', {
        assistantId: otherId,
        action: 'background',
      }),
    ).toBe(true);

    // releasing one background slot allows the fourth
    handles[0].close();
    expect(
      turns.control(login, 'c1', { assistantId: ids[3], action: 'background' }),
    ).toBe(true);
    expect(handles[3].background).toBe(true);
    expect(
      typeof turns.control(login, 'c1', {
        assistantId: ids[3],
        action: 'background',
      }),
    ).toBe('boolean');
  });

  it('forbids device contexts from entering background', () => {
    const turns = new CloudTurns();
    const id = randomUUID();
    const device = makeContext({ claim: true });
    const upstream = new AbortController();
    const handle = turns.register(device.context, 'c1', id, upstream);
    expect(handle.background).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'background' }),
    ).toBe(false);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);
    expect(device.detach).not.toHaveBeenCalled();
    expect(upstream.signal.aborted).toBe(false);
  });

  it('persists before tools, saves model progress, then stops before aborting and closes idempotently', async () => {
    vi.useFakeTimers();
    const turns = new CloudTurns();
    const id = randomUUID();
    const upstream = new AbortController();
    const job: CloudJob = { ...baseJob, assistantId: id };
    const events: string[] = [];
    let releaseCreate!: () => void;
    const store = {
      create: vi.fn(async () => {
        await new Promise<void>((r) => (releaseCreate = r));
        events.push('create');
        return true;
      }),
      save: vi.fn(async (saved: CloudJob) => {
        events.push(`save:${saved.phase}:${saved.calls}`);
        return true;
      }),
      heartbeat: vi.fn(async () => 'active' as const),
      stop: vi.fn(async () => {
        events.push('stop');
        return true;
      }),
      remove: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      terminate: vi.fn(async () => undefined),
    };
    const lease = new CloudLease(
      store as unknown as CloudJobStore,
      job,
      upstream,
    );
    const handle = turns.register(
      makeContext().context,
      'c1',
      id,
      upstream,
      lease,
    );
    const background = turns.manage(login, 'c1', {
      assistantId: id,
      action: 'background',
    });
    const tools = lease.beforeTools().then(() => events.push('tools'));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.create).toHaveBeenCalledTimes(1);
    expect(store.save).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    releaseCreate();
    expect(await background).toBe(true);
    await tools;
    expect(events).toEqual(['create', 'save:tools:0', 'tools']);
    await lease.beforeModel(1, { tokens: 5, bytes: 7 });
    expect(store.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        phase: 'model',
        calls: 1,
        tokens: 5,
        bytes: 7,
      }),
    );

    const stopping = lease.stop();
    handle.close();
    expect(await stopping).toBe(true);
    expect(events).toEqual([
      'create',
      'save:tools:0',
      'tools',
      'save:model:1',
      'stop',
    ]);
    expect(upstream.signal.aborted).toBe(true);
    expect(
      turns.control(login, 'c1', { assistantId: id, action: 'stop' }),
    ).toBe(false);
    await expect(
      turns.manage(login, 'c1', { assistantId: id, action: 'background' }),
    ).resolves.toBe(false);
    await expect(lease.close()).resolves.toBeUndefined();
    expect(store.terminate).toHaveBeenCalledTimes(1);
    expect(store.release).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases a paused lease and a lost lease without executing tools', async () => {
    vi.useFakeTimers();
    const id = randomUUID();
    const job = { ...baseJob, assistantId: id } as CloudJob;
    for (const heartbeat of ['active', 'lost'] as const) {
      const upstream = new AbortController();
      const store = {
        create: vi.fn(async () => true),
        save: vi.fn(async () => true),
        heartbeat: vi.fn(async () => heartbeat),
        stop: vi.fn(async () => true),
        remove: vi.fn(async () => undefined),
        release: vi.fn(async () => undefined),
        terminate: vi.fn(async () => undefined),
      };
      const lease = new CloudLease(
        store as unknown as CloudJobStore,
        { ...job },
        upstream,
      );
      await expect(lease.persist(() => true)).resolves.toBe(true);
      if (heartbeat === 'active') {
        lease.pause();
        expect(upstream.signal.aborted).toBe(true);
      } else {
        await vi.advanceTimersByTimeAsync(3000);
        expect(upstream.signal.aborted).toBe(true);
      }
      expect(lease.suspended).toBe(true);
      const tool = vi.fn();
      await lease.beforeTools().then(tool, () => undefined);
      expect(tool).not.toHaveBeenCalled();
      await lease.close();
      expect(store.release).toHaveBeenCalledTimes(1);
      expect(store.terminate).not.toHaveBeenCalled();
      expect(store.stop).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
