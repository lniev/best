import { addAbortListener } from 'node:events';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';
import { allow, McpCatalogError } from '../mcp/catalog/catalog-policy.js';
import {
  affectsRead,
  type PinnedRead,
  type ReadInvalidation,
} from './plugin-read-source.js';

export type PluginReadRegistration = Readonly<{
  pin: PinnedRead;
  signal: AbortSignal;
  assertLive(): void;
  cancel(): void;
  unregister(): void;
}>;

type Entry = {
  stop: AbortController;
  listener: ReturnType<typeof addAbortListener>;
};

// Project only source identifiers. Never retain a caller's wider scope or payload.
function snapshot(pin: PinnedRead): PinnedRead {
  const {
    userId,
    installationId,
    source,
    pluginId,
    version,
    revisionId,
    packageDigest,
  } = pin.at;
  return Object.freeze({
    at: Object.freeze({
      userId,
      installationId,
      source,
      pluginId,
      version,
      revisionId,
      packageDigest,
    }),
    linkId: pin.linkId,
    ref: pin.ref,
    bindingRef: pin.bindingRef,
    connectionId: pin.connectionId,
    serviceId: pin.serviceId,
    revision: pin.revision,
    toolId: pin.toolId,
    definitionHash: pin.definitionHash,
    bindingKey: pin.bindingKey,
  });
}

@Injectable()
export class PluginReadRegistry implements OnModuleDestroy {
  private readonly active = new Map<PinnedRead, Entry>();
  private closed = false;

  // Register before rechecking the original source. A live handle only rules
  // out local cancellation; it never proves current permission.
  register(
    login: AuthLogin,
    original: PinnedRead,
    parent: AbortSignal,
  ): PluginReadRegistration {
    const pin = snapshot(original);
    parent.throwIfAborted();
    allow(!this.closed && login.userId === pin.at.userId);
    const stop = new AbortController();
    const cancel = (reason?: unknown) => {
      if (this.detach(pin)) stop.abort(reason);
    };
    const listener = addAbortListener(parent, () => cancel(parent.reason));
    this.active.set(pin, { stop, listener });

    return Object.freeze({
      pin,
      signal: stop.signal,
      assertLive: () => {
        stop.signal.throwIfAborted();
        parent.throwIfAborted();
        if (!this.active.has(pin)) throw new McpCatalogError('cancelled');
      },
      cancel: () => cancel(),
      unregister: () => {
        this.detach(pin);
      },
    });
  }

  readonly invalidate = (changes: readonly ReadInvalidation[]) => {
    this.abortMatching((pin) =>
      changes.some((change) => affectsRead(pin, change)),
    );
  };

  onModuleDestroy() {
    this.closed = true;
    this.abortMatching(() => true);
  }

  private detach(pin: PinnedRead) {
    const entry = this.active.get(pin);
    if (!entry) return;
    this.active.delete(pin);
    entry.listener[Symbol.dispose]();
    return entry.stop;
  }

  private abortMatching(matches: (pin: PinnedRead) => boolean) {
    // Detach the entire batch before any synchronous abort listener can
    // re-enter, consume a sibling's confirmation or unregister another hit.
    const stopped: AbortController[] = [];
    for (const pin of this.active.keys()) {
      if (matches(pin)) {
        const stop = this.detach(pin);
        if (stop) stopped.push(stop);
      }
    }
    for (const stop of stopped) stop.abort();
  }
}
