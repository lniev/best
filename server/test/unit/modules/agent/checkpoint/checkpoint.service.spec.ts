import { emptyCheckpoint } from '@langchain/langgraph-checkpoint';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { Pool } from 'pg';
import { PrismaService } from '../../../../../src/database/prisma.service.js';
import {
  CheckpointError,
  CheckpointService,
} from '../../../../../src/modules/agent/checkpoint/checkpoint.service.js';

const attempt = {
  userId: 7,
  conversationId: 'conversation',
  assistantId: 'answer',
  previousAssistantId: null,
};

describe('CheckpointService', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://127.0.0.1/unused');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('opens one pool on demand without running DDL and closes it once', async () => {
    const query = vi
      .spyOn(Pool.prototype, 'query')
      .mockImplementation(async () => ({ rows: [{ ready: true }] }));
    const setup = vi
      .spyOn(PostgresSaver.prototype, 'setup')
      .mockResolvedValue();
    const end = vi.spyOn(Pool.prototype, 'end');
    const remove = vi
      .spyOn(PostgresSaver.prototype, 'deleteThread')
      .mockResolvedValue();
    const service = new CheckpointService(new PrismaService());
    expect(query).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([
      service.open(attempt),
      service.open({ ...attempt, userId: 8 }),
    ]);
    expect(a.threadId).not.toBe(b.threadId);
    expect(query).toHaveBeenCalledOnce();
    expect(setup).not.toHaveBeenCalled();
    await service.deleteThread(attempt);
    expect(remove).toHaveBeenCalledExactlyOnceWith(a.threadId);
    await service.onApplicationShutdown();
    await service.onApplicationShutdown();
    expect(end).toHaveBeenCalledOnce();
    await expect(service.open(attempt)).rejects.toThrow(CheckpointError);
  });

  it('releases failed pools and rechecks after deployment or connectivity recovery', async () => {
    const query = vi
      .spyOn(Pool.prototype, 'query')
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('credentials'), { code: '42P01' });
      })
      .mockImplementationOnce(async () => ({ rows: [{ ready: false }] }))
      .mockImplementationOnce(async () => {
        throw new Error('credentials');
      })
      .mockImplementationOnce(async () => ({ rows: [{ ready: true }] }));
    const end = vi.spyOn(Pool.prototype, 'end');
    const service = new CheckpointService(new PrismaService());
    for (const reason of ['not_ready', 'not_ready', 'unavailable']) {
      await expect(service.open(attempt)).rejects.toMatchObject({
        reason,
        message: 'Checkpoint storage ' + reason,
      });
    }
    expect(end).toHaveBeenCalledTimes(3);
    await service.open(attempt);
    expect(query).toHaveBeenCalledTimes(4);
    await service.onApplicationShutdown();
    expect(end).toHaveBeenCalledTimes(4);
  });

  it('denies checkpoint and task writes after the business attempt closes', async () => {
    vi.spyOn(Pool.prototype, 'query').mockImplementation(async () => ({
      rows: [{ ready: true }],
    }));
    const put = vi.spyOn(PostgresSaver.prototype, 'put').mockResolvedValue({});
    const writes = vi
      .spyOn(PostgresSaver.prototype, 'putWrites')
      .mockResolvedValue();
    const prisma = new PrismaService();
    vi.spyOn(prisma, '$queryRaw').mockResolvedValue([]);
    vi.spyOn(prisma, '$transaction').mockImplementation((callback) =>
      callback(prisma),
    );
    const service = new CheckpointService(prisma);
    const { checkpointer, threadId } = await service.open(attempt);
    const config = {
      configurable: { thread_id: threadId, checkpoint_id: 'checkpoint' },
    };
    await expect(
      checkpointer.put(
        config,
        emptyCheckpoint(),
        { source: 'loop', step: 1, parents: {} },
        {},
      ),
    ).rejects.toThrow(CheckpointError);
    await expect(
      checkpointer.putWrites(config, [['messages', 'late']], 'task'),
    ).rejects.toThrow(CheckpointError);
    expect(put).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    await service.onApplicationShutdown();
  });
});
