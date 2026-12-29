import type { RunnableConfig } from '@langchain/core/runnables';
import {
  ERROR,
  MemorySaver,
  emptyCheckpoint,
} from '@langchain/langgraph-checkpoint';
import {
  type AttemptSaver,
  CheckpointError,
  createAttempt,
} from '../../../../../src/modules/agent/checkpoint/attempt-saver.js';

const attempt = {
  userId: 42,
  conversationId: 'conversation',
  assistantId: 'confirmed',
  previousAssistantId: null,
};

function start({ threadId }: AttemptSaver) {
  return { configurable: { thread_id: threadId, checkpoint_ns: '' } };
}

function save(run: AttemptSaver, parent: RunnableConfig = start(run)) {
  const metadata = {
    source: 'loop' as const,
    step: 1,
    parents: {},
    delta_writes_versioned: true,
    counters_since_delta_snapshot: { messages: [1, 2] as [number, number] },
    secret: 'never serialize arbitrary metadata',
  };
  return run.checkpointer.put(parent, emptyCheckpoint(), metadata, {});
}

describe('attempt saver', () => {
  it('selects a confirmed branch, never implicitly resumes the newest attempt', async () => {
    const saver = new MemorySaver();
    const confirmed = createAttempt(saver, attempt);
    const parent = await save(confirmed);
    const next = { ...attempt, previousAssistantId: 'confirmed' };
    const failed = createAttempt(saver, { ...next, assistantId: 'failed' });
    const abandoned = await save(failed, parent);
    const retry = createAttempt(saver, { ...next, assistantId: 'retry' });
    expect(await retry.checkpointer.getTuple(start(retry))).toBeUndefined();
    expect((await retry.latest('confirmed'))?.config).toEqual(parent);
    await expect(retry.latest('failed')).rejects.toThrow(CheckpointError);
    await expect(retry.checkpointer.getTuple(abandoned)).rejects.toThrow(
      CheckpointError,
    );
    await save(retry, parent);
    const saved = await retry.latest('retry');
    expect(saved?.parentConfig).toEqual(parent);
    expect(saved?.metadata).toMatchObject({
      bestAssistantId: 'retry',
      bestPreviousAssistantId: 'confirmed',
      delta_writes_versioned: true,
      counters_since_delta_snapshot: { messages: [1, 2] },
    });
    expect(saved?.metadata).not.toHaveProperty('secret');
  });

  it('keeps different owners isolated and disables graph-level deletion', async () => {
    const saver = new MemorySaver();
    const first = createAttempt(saver, attempt);
    const other = createAttempt(saver, { ...attempt, userId: 43 });
    const config = await save(first);
    expect(await other.latest(attempt.assistantId)).toBeUndefined();
    await expect(other.checkpointer.getTuple(config)).rejects.toThrow(
      CheckpointError,
    );
    await expect(
      other.checkpointer.putWrites(config, [['messages', 'x']], 'task'),
    ).rejects.toThrow(CheckpointError);
    await expect(
      first.checkpointer.deleteThread(first.threadId),
    ).rejects.toThrow(CheckpointError);
    expect(await first.latest(attempt.assistantId)).toBeDefined();
  });

  it('keeps normal writes, excludes raw errors and delegates exact delta history', async () => {
    const saver = new MemorySaver();
    const run = createAttempt(saver, attempt);
    const config = await save(run);
    await run.checkpointer.putWrites(
      config,
      [
        [ERROR, new Error('private')],
        ['messages', 'answer'],
      ],
      'node',
    );
    expect((await run.latest(attempt.assistantId))?.pendingWrites).toEqual([
      ['node', 'messages', 'answer'],
    ]);
    const delta = vi.spyOn(saver, 'getDeltaChannelHistory');
    const options = { config, channels: ['messages'] };
    await run.checkpointer.getDeltaChannelHistory(options);
    expect(delta).toHaveBeenCalledWith(options);
    vi.spyOn(saver, 'getNextVersion').mockReturnValue(3.25);
    expect(run.checkpointer.getNextVersion(2)).toBe(3.25);
  });

  it('replaces backend failures with a safe error and never guesses a result', async () => {
    const saver = new MemorySaver();
    const run = createAttempt(saver, attempt);
    vi.spyOn(saver, 'put').mockRejectedValue(new Error('sensitive payload'));
    await expect(save(run)).rejects.toMatchObject({
      reason: 'unavailable',
      message: 'Checkpoint storage unavailable',
    });
    expect(await run.latest(attempt.assistantId)).toBeUndefined();
  });
});
