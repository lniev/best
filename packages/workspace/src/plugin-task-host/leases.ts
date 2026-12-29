import {
  PLUGIN_TASK_LEASE_MS,
  PLUGIN_TASK_LEASE_RENEW_MS,
  pluginTaskLeaseSchema,
} from "@best/contracts";
import { TaskError, type PackageTarget, type TaskLease } from "../plugin-tasks";
import type { Authority } from "./authority";
import type { PluginTaskHostOptions } from "./types";

type Renew = NonNullable<PluginTaskHostOptions["renew"]>;
type Member = {
  target: PackageTarget;
  until: number;
  lost: AbortController;
  ready(): void;
  active: boolean;
};
const margin = 1000;

// One scheduler per exclusive login writer. No view, task, or user input
// participates in the transport. Different views still need separate grants.
export function taskLeases(auth: Authority, renew: Renew | undefined) {
  const groups = new Map<string, ReturnType<typeof installation>>();
  return {
    acquire(target: PackageTarget, until: number) {
      if (!renew || !Number.isSafeInteger(until) || until <= Date.now())
        throw new TaskError("NOT_READY");
      const key = JSON.stringify([
        target.installationId,
        target.version,
        target.revisionId,
        target.packageDigest,
      ]);
      let group = groups.get(key);
      if (!group) {
        group = installation(auth, renew, target.installationId, () =>
          groups.delete(key),
        );
        groups.set(key, group);
      }
      return group.join(target, until);
    },
    refresh() {
      for (const group of [...groups.values()]) group.validate();
    },
    clear(id?: string) {
      for (const group of [...groups.values()])
        if (!id || id === group.id) group.close();
    },
  };
}

function installation(
  auth: Authority,
  renew: Renew,
  id: string,
  remove: () => void,
) {
  const members = new Set<Member>();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const origin = Date.now();
  const start = performance.now();
  let wall = origin;
  let mono = start;
  let deadline = Infinity;
  let next = 0;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function close() {
    if (signal.aborted) return;
    clearTimeout(timer);
    remove();
    lifetime.abort();
    for (const member of members) {
      member.lost.abort();
      member.ready();
    }
    members.clear();
  }

  function now() {
    const date = Date.now();
    const elapsed = performance.now();
    const projected = origin + (elapsed - start);
    const time = Math.max(date, projected);
    if (
      !Number.isFinite(time) ||
      date < wall ||
      elapsed < mono ||
      Math.abs(date - projected) >= margin ||
      time >= deadline
    )
      close();
    wall = date;
    mono = elapsed;
    return time;
  }

  function drop(member: Member) {
    if (!members.delete(member)) return;
    if (!members.size) close();
  }

  function valid(member: Member, time: number) {
    const { target, until } = member;
    if (signal.aborted || !members.has(member)) return false;
    if (time < until && auth.canHold(target) && !signal.aborted) return true;
    drop(member);
    member.lost.abort();
    member.ready();
    return false;
  }

  // A single alarm serves both the five-second cadence and hard cutoffs,
  // including while a platform request is stalled or ignores cancellation.
  function schedule() {
    clearTimeout(timer);
    const time = now();
    if (signal.aborted) return;
    let wake = deadline;
    for (const member of members) {
      wake = Math.min(wake, member.until);
      if (member.active && !pending) wake = Math.min(wake, next);
    }
    timer = setTimeout(tick, Math.max(0, Math.ceil(wake - time)));
  }

  function validate() {
    const time = now();
    for (const member of members) valid(member, time);
    return time;
  }

  function tick() {
    const time = validate();
    if (signal.aborted) return;
    const active = [...members].find((member) => member.active);
    if (!pending && time >= next && (active || !next)) {
      const first = active ?? members.values().next().value;
      if (first) void request(first.target);
    } else schedule();
  }

  async function request(target: PackageTarget) {
    pending = true;
    const sent = Math.min(wall, origin + (mono - start));
    const limit = Math.min(
      sent + PLUGIN_TASK_LEASE_MS - margin,
      auth.verifiedAt() + PLUGIN_TASK_LEASE_MS,
    );
    deadline = Math.min(deadline, limit);
    next = Math.max(wall, origin + (mono - start)) + PLUGIN_TASK_LEASE_RENEW_MS;
    schedule();
    if (signal.aborted) return;
    try {
      const reply = pluginTaskLeaseSchema.parse(await renew(target, signal));
      if (signal.aborted) return;
      validate();
      if (signal.aborted) return;
      if (
        reply.userId !== target.userId ||
        reply.installationId !== target.installationId ||
        reply.version !== target.version ||
        reply.revisionId !== target.revisionId
      )
        return close();
      deadline = limit;
      pending = false;
      for (const member of members) member.ready();
      schedule();
    } catch {
      close();
    }
  }

  function join(target: PackageTarget, until: number): TaskLease {
    let resolve!: () => void;
    const ready = new Promise<void>((done) => {
      resolve = done;
    });
    const member = {
      target,
      until,
      lost: new AbortController(),
      ready: resolve,
      active: false,
    };
    members.add(member);
    tick();
    if (!pending || signal.aborted) resolve();
    function check() {
      const time = now();
      if (!valid(member, time) || deadline === Infinity)
        throw new TaskError("STALE_CONTEXT");
      return Math.min(deadline, until) - time;
    }
    return {
      ready,
      signal: member.lost.signal,
      check,
      activate() {
        member.active = true;
        schedule();
      },
      release() {
        drop(member);
      },
    };
  }
  return { id, join, close, validate };
}
