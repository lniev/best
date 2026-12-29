import type { PluginSdkClient, PluginTaskSnapshot } from '@best/contracts';
import type { Channel } from './channel.js';
import { hasFields, invalid, isId } from './frames.js';

export type Updates = Map<string, (snapshot: PluginTaskSnapshot) => void>;

export function subscriptions(
  channel: Channel,
  updates: Updates,
  get: PluginSdkClient['tasks']['get'],
): PluginSdkClient['tasks']['subscribe'] {
  return (params, deliver) => {
    if (
      !hasFields(params, ['taskId', 'after']) ||
      !isId(params.taskId) ||
      !Number.isSafeInteger(params.after) ||
      params.after < 0 ||
      Object.is(params.after, -0) ||
      typeof deliver !== 'function'
    )
      throw invalid();
    const { taskId } = params;
    let { after } = params;
    const subscriptionId = channel.nextId();
    let active = false;
    let previous: PluginTaskSnapshot | undefined;
    let refreshing = false;
    let latest: PluginTaskSnapshot | undefined;

    function detach() {
      if (!updates.delete(subscriptionId)) return;
      active = false;
      latest = undefined;
      // Host cleanup is best effort. An absent reply cannot reactivate it.
      try {
        void channel
          .request({
            requestId: channel.nextId(),
            method: 'tasks.unsubscribe',
            params: { subscriptionId },
          })
          .catch(() => {});
      } catch {
        channel.close(false);
      }
    }

    function publish(snapshot: PluginTaskSnapshot) {
      if (!updates.has(subscriptionId) || snapshot.seq <= after) return;
      if (
        previous?.progress &&
        (snapshot.progress?.total !== previous.progress.total ||
          snapshot.progress.completed < previous.progress.completed)
      )
        return;
      if (
        previous &&
        ['cancelled', 'failed', 'interrupted'].includes(previous.state)
      )
        return;
      if (
        previous?.state === 'succeeded' &&
        !(
          previous.result === 'available' &&
          snapshot.state === 'succeeded' &&
          snapshot.result === 'expired'
        )
      )
        return;
      if (
        previous?.state === 'cancelling' &&
        !['cancelled', 'failed', 'interrupted'].includes(snapshot.state)
      )
        return;
      after = snapshot.seq;
      previous = {
        ...snapshot,
        progress: snapshot.progress && { ...snapshot.progress },
      };
      try {
        deliver(snapshot);
      } catch {
        detach();
      }
    }

    // A single get repairs a gap. Retain at most the newest event arriving
    // in flight, and never publish that event ahead of the host snapshot.
    async function refresh(minimum: number) {
      refreshing = true;
      try {
        const snapshot = await get({ taskId });
        if (snapshot.seq >= minimum) publish(snapshot);
      } catch {
        detach();
      } finally {
        refreshing = false;
      }
      const buffered = latest;
      latest = undefined;
      if (buffered && updates.has(subscriptionId)) update(buffered);
    }

    function update(snapshot: PluginTaskSnapshot) {
      if (!active || snapshot.taskId !== taskId || snapshot.seq <= after)
        return;
      if (refreshing) {
        if (!latest || latest.seq < snapshot.seq) latest = snapshot;
      } else if (snapshot.seq !== after + 1) void refresh(snapshot.seq);
      else publish(snapshot);
    }

    updates.set(subscriptionId, update);
    void channel
      .request(
        {
          requestId: subscriptionId,
          method: 'tasks.subscribe',
          params: { taskId, after },
        },
        () => {
          active = true;
        },
      )
      .catch((error) => {
        if (error?.code === 'TIMEOUT') detach();
        else updates.delete(subscriptionId);
      });
    return detach;
  };
}
