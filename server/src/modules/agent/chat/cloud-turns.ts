import type { CloudTurnControl } from '@best/contracts';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import type { McpChatContext } from '../tool/mcp-run.js';
import type { CloudJobStore } from './cloud-job-store.js';
import type { CloudLease } from './cloud-lease.js';

const MAX_BACKGROUND_PER_USER = 3;

type CloudLifecycle = NonNullable<McpChatContext['lifecycle']>;

type CloudTurn = {
  signal: AbortSignal;
  userId: number;
  sessionId: string;
  conversationId: string;
  assistantId: string;
  upstream: AbortController;
  lifecycle: CloudLifecycle;
  background: boolean;
  stopped: boolean;
  ephemeralBrowser: boolean;
  lease?: CloudLease;
};

export class CloudTurns {
  private readonly turns = new Map<string, CloudTurn>();

  register(
    context: McpChatContext | undefined,
    conversationId: string,
    assistantId: string,
    upstream: AbortController,
    lease?: CloudLease,
    ephemeralBrowser = false,
  ): { readonly background: boolean; close(): void } {
    const lifecycle = context?.lifecycle;
    if (
      !context ||
      !lifecycle ||
      context.claim ||
      this.turns.has(assistantId)
    ) {
      return { background: false, close() {} };
    }
    const entry: CloudTurn = {
      signal: context.signal,
      userId: context.login.userId,
      sessionId: context.login.sessionId,
      conversationId,
      assistantId,
      upstream,
      lifecycle,
      background: lease?.persistent ?? false,
      stopped: false,
      ephemeralBrowser,
      lease,
    };
    this.turns.set(assistantId, entry);
    let closed = false;
    return {
      get background() {
        return entry.background;
      },
      close: () => {
        if (closed) return;
        closed = true;
        const current = this.turns.get(assistantId);
        if (current !== entry) return;
        this.turns.delete(assistantId);
        try {
          lifecycle.close();
        } catch {
          // lifecycle cleanup must not break turn completion
        }
      },
    };
  }

  private match(
    login: AuthLogin,
    conversationId: string,
    body: CloudTurnControl,
  ): CloudTurn | undefined {
    const entry = this.turns.get(body.assistantId);
    if (
      !entry ||
      entry.stopped ||
      entry.signal.aborted ||
      entry.upstream.signal.aborted ||
      entry.userId !== login.userId ||
      entry.sessionId !== login.sessionId ||
      entry.conversationId !== conversationId ||
      entry.assistantId !== body.assistantId
    ) {
      return undefined;
    }
    return entry;
  }

  pauseAll(): void {
    for (const entry of this.turns.values()) entry.lease?.pause();
  }

  control(
    login: AuthLogin,
    conversationId: string,
    body: CloudTurnControl,
  ): boolean {
    const entry = this.match(login, conversationId, body);
    if (!entry) return false;
    if (body.action === 'stop') {
      entry.stopped = true;
      entry.upstream.abort();
      return true;
    }
    if (entry.background) return true;
    let backgroundCount = 0;
    for (const turn of this.turns.values()) {
      if (
        turn.userId === login.userId &&
        turn.assistantId !== entry.assistantId &&
        turn.background
      )
        backgroundCount++;
    }
    if (backgroundCount >= MAX_BACKGROUND_PER_USER) return false;
    let detached = false;
    try {
      detached = entry.lifecycle.detach() === true;
    } catch {
      detached = false;
    }
    if (!detached) return false;
    entry.background = true;
    return true;
  }

  async manage(
    login: AuthLogin,
    conversationId: string,
    body: CloudTurnControl,
    store?: CloudJobStore,
  ): Promise<boolean> {
    const entry = this.match(login, conversationId, body);
    if (!entry) {
      const exists = this.turns.has(body.assistantId);
      if (exists) return false;
      if (body.action === 'stop' && store) {
        return await store.stop(login, conversationId, body.assistantId);
      }
      return false;
    }
    const lease = entry.lease;
    if (!lease) {
      if (
        store &&
        body.action === 'background' &&
        !entry.background &&
        !entry.ephemeralBrowser
      )
        return false;
      return this.control(login, conversationId, body);
    }
    if (body.action === 'stop') {
      if (await lease.stop()) {
        entry.stopped = true;
        return true;
      }
      return false;
    }
    return await lease.persist(() => this.control(login, conversationId, body));
  }
}
