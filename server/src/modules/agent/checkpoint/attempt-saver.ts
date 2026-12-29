import type { RunnableConfig } from '@langchain/core/runnables';
import {
  BaseCheckpointSaver,
  ERROR,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from '@langchain/langgraph-checkpoint';

export type CheckpointScope = { userId: number; conversationId: string };
export type CheckpointAttempt = CheckpointScope & {
  assistantId: string;
  previousAssistantId: string | null;
  runOwner?: string;
};
export type AttemptSaver = {
  threadId: string;
  checkpointer: BaseCheckpointSaver;
  latest(assistantId: string): Promise<CheckpointTuple | undefined>;
};

export class CheckpointError extends Error {
  constructor(readonly reason: 'not_ready' | 'unavailable' = 'unavailable') {
    super('Checkpoint storage ' + reason);
  }
}

export function threadIdFor({ userId, conversationId }: CheckpointScope) {
  if (!Number.isSafeInteger(userId) || userId <= 0 || !conversationId) {
    throw new CheckpointError();
  }
  return `best:${userId}:${conversationId}`;
}

export async function storage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof CheckpointError) throw error;
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error.code === '42P01' || error.code === '3F000')
    ) {
      throw new CheckpointError('not_ready');
    }
    throw new CheckpointError();
  }
}

type WriteGuard = <T>(operation: () => Promise<T>) => Promise<T>;

// One adapter per run. Only the underlying saver and pool are shared.
class AttemptCheckpointer extends BaseCheckpointSaver {
  constructor(
    private readonly saver: BaseCheckpointSaver,
    readonly threadId: string,
    private readonly assistantId: string,
    private readonly previousAssistantId: string | null,
    private readonly write: WriteGuard,
  ) {
    super(saver.serde);
  }

  private checkThread(config: RunnableConfig) {
    if (config.configurable?.thread_id !== this.threadId) {
      throw new CheckpointError();
    }
  }

  private checkAssistant(id: unknown) {
    if (!id || (id !== this.assistantId && id !== this.previousAssistantId)) {
      throw new CheckpointError();
    }
  }

  override getNextVersion(current: number | undefined) {
    return this.saver.getNextVersion(current);
  }

  async getTuple(config: RunnableConfig) {
    this.checkThread(config);
    // An empty start must never pick up an abandoned branch.
    if (!config.configurable?.checkpoint_id) return undefined;
    const tuple = await storage(() => this.saver.getTuple(config));
    if (tuple)
      this.checkAssistant(
        tuple.metadata && 'bestAssistantId' in tuple.metadata
          ? tuple.metadata.bestAssistantId
          : undefined,
      );
    return tuple;
  }

  override getDeltaChannelHistory(options: {
    config: RunnableConfig;
    channels: string[];
  }) {
    this.checkThread(options.config);
    if (!options.config.configurable?.checkpoint_id)
      throw new CheckpointError();
    // The official saver follows the exact parent chain, including earlier turns.
    return storage(() => this.saver.getDeltaChannelHistory(options));
  }

  async *list(config: RunnableConfig, options?: CheckpointListOptions) {
    this.checkThread(config);
    const bestAssistantId: unknown =
      options?.filter?.bestAssistantId ?? this.assistantId;
    this.checkAssistant(bestAssistantId);
    try {
      yield* this.saver.list(config, {
        ...options,
        filter: { ...options?.filter, bestAssistantId },
      });
    } catch {
      throw new CheckpointError();
    }
  }

  async latest(assistantId: string) {
    this.checkAssistant(assistantId);
    const config = {
      configurable: { thread_id: this.threadId, checkpoint_ns: '' },
    };
    for await (const tuple of this.list(config, {
      filter: { bestAssistantId: assistantId },
      limit: 1,
    }))
      return tuple;
    return undefined;
  }

  put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    newVersions: ChannelVersions,
  ) {
    this.checkThread(config);
    // Retain LangGraph's delta bookkeeping, but no arbitrary runnable metadata.
    const saved = {
      source: metadata.source,
      step: metadata.step,
      parents: metadata.parents,
      counters_since_delta_snapshot: metadata.counters_since_delta_snapshot,
      delta_writes_versioned:
        'delta_writes_versioned' in metadata &&
        metadata.delta_writes_versioned === true,
      bestAssistantId: this.assistantId,
      bestPreviousAssistantId: this.previousAssistantId,
    };
    return storage(() =>
      this.write(() => this.saver.put(config, checkpoint, saved, newVersions)),
    );
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string,
    taskPath?: string,
  ) {
    this.checkThread(config);
    const safe = writes.filter(([channel]) => channel !== ERROR);
    if (!safe.length) return;
    await storage(() =>
      this.write(() => this.saver.putWrites(config, safe, taskId, taskPath)),
    );
  }

  async deleteThread(): Promise<void> {
    // Only the business deletion path can remove a whole thread.
    throw new CheckpointError();
  }
}

export function createAttempt(
  saver: BaseCheckpointSaver,
  attempt: CheckpointAttempt,
  write: WriteGuard = (operation) => operation(),
): AttemptSaver {
  const threadId = threadIdFor(attempt);
  const checkpointer = new AttemptCheckpointer(
    saver,
    threadId,
    attempt.assistantId,
    attempt.previousAssistantId,
    write,
  );
  return {
    threadId,
    checkpointer,
    latest: (id) => checkpointer.latest(id),
  };
}
