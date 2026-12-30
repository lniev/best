import { expect, it, vi } from "vitest";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import { LOCAL_PROFILE_ID } from "../../../../../src/shared/local-profile";
import {
  createAgentClient,
  currentAgentSession,
} from "../../../../../src/renderer/src/agent/client";

const member = { status: "authenticated", user: { id: 7, username: "test" } } as const;
const loading = { status: "loading", user: null } as const;

it.each(["anonymous", "error"] as const)(
  "only accepts a current %s snapshot for the dedicated local profile",
  (status) => {
    const session = { status, user: null };
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, session)).toBe(true);
    expect(currentAgentSession(LOCAL_PROFILE_ID, false, session, session)).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, { ...session })).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, member)).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, undefined)).toBe(false);
    expect(currentAgentSession(member.user.id, true, session, session)).toBe(false);
  },
);

it("keeps signed-in IPC bound to the exact account and never opens a profile while restoring", () => {
  expect(currentAgentSession(LOCAL_PROFILE_ID, true, loading, loading)).toBe(false);
  expect(currentAgentSession(LOCAL_PROFILE_ID, true, member, member)).toBe(false);
  expect(currentAgentSession(7, true, member, member)).toBe(false);
  expect(currentAgentSession(7, false, member, member)).toBe(true);
  expect(currentAgentSession(8, false, member, member)).toBe(false);
  expect(currentAgentSession(7, false, member, { ...member })).toBe(false);
});

it("accepts device history and local commands in the same anonymous session", async () => {
  const session = { status: "anonymous", user: null } as const;
  const local = { userId: LOCAL_PROFILE_ID, revision: 1, agents: [], projects: [], tasks: [] };
  const request = vi.fn().mockResolvedValueOnce(local).mockResolvedValueOnce({
    ...local, revision: 2, defaultAgentId: "codex",
  });
  const bridge = { request, onChange: () => () => {} } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () =>
    currentAgentSession(LOCAL_PROFILE_ID, true, session, session),
  );
  const unsubscribe = client.subscribe(() => {});
  await Promise.resolve();
  expect(client.snapshot().snapshot).toEqual(local);
  const command = { op: "defaultAgent", agentId: "codex" } as const;
  expect((await client.send(command))?.defaultAgentId).toBe("codex");
  expect(request.mock.calls).toEqual([[{ op: "snapshot" }], [command]]);
  unsubscribe();
});

it("discards an in-flight device profile response and refuses commands after sign-in", async () => {
  const session = { status: "anonymous", user: null } as const;
  let current: typeof session | typeof member = session;
  const pending = Promise.withResolvers<LocalSnapshot>();
  const request = vi.fn(() => pending.promise);
  const bridge = { request, onChange: () => () => {} } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () =>
    currentAgentSession(LOCAL_PROFILE_ID, true, session, current),
  );
  const notify = vi.fn();
  const unsubscribe = client.subscribe(notify);
  expect(request).toHaveBeenCalledExactlyOnceWith({ op: "snapshot" });
  current = member;
  pending.resolve({ userId: LOCAL_PROFILE_ID, revision: 1, agents: [], projects: [], tasks: [] });
  await pending.promise;
  expect(notify).not.toHaveBeenCalled();
  expect(client.snapshot().snapshot).toBeUndefined();
  await client.send({ op: "pick" });
  expect(request).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("rejects an account snapshot returned by the device bridge", async () => {
  const wrong = { userId: member.user.id, revision: 1, agents: [], projects: [], tasks: [] };
  const bridge = {
    request: async () => wrong,
    onChange: () => () => {},
  } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () => true);
  const unsubscribe = client.subscribe(() => {});
  await Promise.resolve();
  expect(client.snapshot().snapshot).toBeUndefined();
  expect(client.snapshot().error).toContain("登录状态已变化");
  unsubscribe();
});
