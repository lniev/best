import { setImmediate } from "node:timers/promises";
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { expect, it, onTestFinished, vi } from "vitest";
import { ChatScreen, LocalWorkspace } from "@best/workspace";
import { createWorkspaceClients } from "@best/workspace/clients";
import { LoginForm, LoginScreen } from "@best/workspace/login";
import { DesktopScreen } from "../../../../src/renderer/src/screen";
import { LOCAL_PROFILE_ID } from "../../../../src/shared/local-profile";

vi.mock("@best/workspace", () => ({
  ChatScreen: vi.fn(() => null),
  LocalWorkspace: vi.fn(() => null),
}));
vi.mock("@best/workspace/login", () => ({
  LoginScreen: vi.fn(() => null),
  LoginForm: vi.fn(() => null),
}));
vi.mock("../../../../src/renderer/src/agent/panel", () => ({ LocalAgentPanel: vi.fn() }));
vi.mock("../../../../src/renderer/src/plugin-host", () => ({ desktopPluginHost: {} }));
vi.mock("../../../../src/renderer/src/backend-plugins/panel", () => ({ BackendPlugins: vi.fn() }));

function setup(startAnonymous: boolean) {
  vi.clearAllMocks();
  const location = new URL("https://best.invalid/");
  const openLocal = vi.fn(async () => true);
  const shown = vi.fn();
  const doc = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
    createElement: (name: string) => node(name),
    createElementNS: (_: string, name: string) => node(name),
    createTextNode: (text: string) => ({ nodeType: 3, textContent: text }),
  });
  function node(name: string) {
    return Object.assign(new EventTarget(), {
      ownerDocument: doc, nodeType: 1, tagName: name.toUpperCase(),
      nodeName: name.toUpperCase(), style: {}, setAttribute() {}, removeAttribute() {},
      appendChild() {}, insertBefore() {}, removeChild() {}, showModal: shown, close() {},
    });
  }
  const storage = new Map<string, string>();
  vi.stubGlobal("window", Object.assign(new EventTarget(), {
    document: doc, location, HTMLIFrameElement: class {},
    history: { replaceState(_state: unknown, _title: string, hash: string) { location.hash = hash; } },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    navigator: { locks: { request: (_key: string, run: () => void) => run() } },
    bestLocalAgent: { openLocal },
  }));
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: URL) => {
    requests.push(url.pathname);
    if (url.pathname.endsWith("/refresh")) throw new TypeError("offline");
    const data = url.pathname.endsWith("/logout") ? null : {
      user: { id: 9, username: "test" }, tokenType: "Bearer", accessToken: "fixture", expiresIn: 900,
    };
    return Response.json({ code: 0, data, message: "ok", requestId: "fixture" });
  });
  const clients = createWorkspaceClients({ startAnonymous });
  const root = createRoot(node("div") as unknown as HTMLElement);
  onTestFinished(async () => {
    root.unmount();
    clients.auth.dispose();
    clients.query.clear();
    await setImmediate();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  const unmount = vi.fn();
  vi.mocked(LocalWorkspace).mockImplementation(function LocalProbe() {
    useEffect(() => () => { unmount(); }, []);
    return <></>;
  });
  const render = () => flushSync(() => root.render(<DesktopScreen clients={clients} />));
  return { clients, render, openLocal, requests, shown, unmount };
}

it("waits on a busy history database, retries on focus and stops after opening", async () => {
  const { render, openLocal, requests } = setup(true);
  vi.useFakeTimers();
  openLocal.mockRejectedValueOnce(new Error("EVERON_HISTORY_BUSY"))
    .mockRejectedValueOnce(new Error("Error: EVERON_HISTORY_BUSY"));
  render();
  await vi.advanceTimersByTimeAsync(1499);
  expect(openLocal).toHaveBeenCalledTimes(1);
  expect(LocalWorkspace).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(openLocal).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(30_000);
  await setImmediate();
  expect(openLocal).toHaveBeenCalledTimes(3);
  expect(LocalWorkspace).toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it("does not retry a non-lock failure automatically", async () => {
  const { render, openLocal } = setup(true);
  vi.useFakeTimers();
  openLocal.mockResolvedValueOnce(false);
  render();
  await vi.advanceTimersByTimeAsync(30_000);
  window.dispatchEvent(new Event("focus"));
  expect(openLocal).toHaveBeenCalledOnce();
  expect(LocalWorkspace).not.toHaveBeenCalled();
});

it.each(["fresh", "unreachable"])("opens the local workspace when the session is %s and isolates sign-in", async (mode) => {
  const { clients, render, openLocal, requests, shown, unmount } = setup(mode === "fresh");
  render();
  await vi.waitFor(() => expect(LocalWorkspace).toHaveBeenCalled());
  const props = vi.mocked(LocalWorkspace).mock.lastCall![0];
  expect(props.userId).toBe(LOCAL_PROFILE_ID);
  expect(openLocal).toHaveBeenCalledOnce();
  expect(requests).toEqual(mode === "fresh" ? [] : ["/api/auth/refresh"]);
  expect(LoginScreen).not.toHaveBeenCalled();
  expect(LoginForm).not.toHaveBeenCalled();
  flushSync(() => props.onLogin());
  expect(shown).toHaveBeenCalledOnce();
  expect(LoginForm).toHaveBeenCalled();
  expect(unmount).not.toHaveBeenCalled();
  await clients.auth.login({ username: "test", password: "test" });
  await vi.waitFor(() => expect(unmount).toHaveBeenCalledOnce());
  expect(ChatScreen).toHaveBeenCalled();
  await clients.auth.logout();
  await vi.waitFor(() => expect(openLocal).toHaveBeenCalledTimes(2));
  expect(clients.auth.getSnapshot().status).toBe("anonymous");
  expect(shown).toHaveBeenCalledOnce();
});
