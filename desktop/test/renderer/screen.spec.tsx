/// <reference types="vite/client" />
import { setImmediate } from "node:timers/promises";
import { useEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ChatScreen } from "@best/workspace";
import { LoginScreen } from "@best/workspace/login";
import { createWorkspaceClients } from "@best/workspace/clients";
import { DesktopScreen } from "../../src/renderer/src/screen";

vi.mock("@best/workspace", () => ({ ChatScreen: vi.fn() }));
vi.mock("@best/workspace/login", () => ({ LoginScreen: vi.fn() }));

it("keeps the chat mounted during promotion, selection and history traversal", ({
  onTestFinished,
}) => {
  // Render the real host and provider with DOM-free screen probes.
  const document = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
  });
  const location = new URL("https://best.invalid/");
  function write(_state: unknown, _title: string, fragment: string) {
    location.hash = fragment;
  }
  const browser = Object.assign(new EventTarget(), {
    document,
    location,
    history: { pushState: write, replaceState: write },
    HTMLIFrameElement: class {},
  });
  vi.stubGlobal("window", browser);
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument: document,
  });
  const root = createRoot(container as unknown as Element);
  const clients = createWorkspaceClients();
  const restore = vi.spyOn(clients.auth, "restore").mockResolvedValue();
  onTestFinished(async () => {
    root.unmount();
    clients.auth.dispose();
    clients.query.clear();
    await setImmediate();
    vi.unstubAllGlobals();
  });

  const unmount = vi.fn();
  const chat = vi.mocked(ChatScreen).mockImplementation(function ChatProbe() {
    useEffect(
      () => () => {
        unmount();
      },
      [],
    );
    return <></>;
  });
  const login = vi.mocked(LoginScreen).mockImplementation(() => <></>);
  flushSync(() => root.render(<DesktopScreen clients={clients} />));
  const { router } = chat.mock.lastCall![0];
  expect(chat.mock.lastCall![0].id).toBeUndefined();
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  flushSync(() => router.replace("/chat/" + first));
  expect(chat.mock.lastCall![0].id).toBe(first);
  flushSync(() => router.push("/chat/" + second));
  expect(chat.mock.lastCall![0].id).toBe(second);
  function traverse(type: string, hash: string) {
    location.hash = hash;
    flushSync(() => browser.dispatchEvent(new Event(type)));
  }
  traverse("popstate", "#/chat/" + first);
  expect(chat.mock.lastCall![0].id).toBe(first);
  traverse("hashchange", "#/chat/" + second);
  expect(chat.mock.lastCall![0].id).toBe(second);
  expect(chat.mock.lastCall![0].router).toBe(router);
  expect(unmount).not.toHaveBeenCalled();

  traverse("popstate", "#/login?returnTo=%2Fchat");
  const props = login.mock.lastCall![0];
  expect(props.router).toBe(router);
  expect(props.fallback).toBe("/chat");
  expect(props.getSearch()).toBe("?returnTo=%2Fchat");
  expect(unmount).toHaveBeenCalledTimes(1);
  expect(restore).toHaveBeenCalledTimes(1);
});
