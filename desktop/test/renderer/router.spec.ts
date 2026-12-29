import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createRouter,
  getSearch,
  readRoute,
} from "../../src/renderer/src/router";

const id = "b393a4c5-7beb-4eb8-8101-eef3102dd5bd";
const chat = "/chat/" + id;
const login = "/login?returnTo=" + encodeURIComponent(chat);

function setup(hash = "") {
  const location = new URL("https://best.invalid/" + hash);
  function write(_state: unknown, _title: string, fragment: string) {
    location.href = new URL(fragment, location).href;
  }
  const history = { pushState: vi.fn(write), replaceState: vi.fn(write) };
  vi.stubGlobal("window", { location, history });
  const update = vi.fn();
  return { location, history, update, router: createRouter(update) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("desktop hash routes", () => {
  it.each(["", "#/", "#/chat", "#/unknown", "#//outside.invalid"])(
    "opens a new chat from %s",
    (hash) => expect(readRoute(hash)).toEqual({ login: false, id: undefined }),
  );

  it("does not add an extra back step for a new chat on the start page", () => {
    const { router, history, location } = setup();
    router.push("/chat");
    expect(history.pushState).not.toHaveBeenCalled();
    expect(location.hash).toBe("#/chat");
  });

  it.each([
    "",
    "deadbeef",
    "%",
    "%2Flogin",
    id + "/other",
    id + "?q",
    id + "#",
  ])("keeps an invalid conversation unavailable on reload: %s", (value) =>
    expect(readRoute("#/chat/" + value)).toEqual({ login: false, id: "" }),
  );

  it("replaces on login and first send, pushes on selection, and reads the latest return query", () => {
    const { router, history, location, update } = setup();
    router.replace("/login");
    expect(getSearch()).toBe("");
    router.replace(login);
    expect(getSearch()).toBe("?returnTo=" + encodeURIComponent(chat));
    router.replace("/");
    expect(getSearch()).toBe("");
    expect(location.hash).toBe("#/chat");
    router.replace("/chat/" + id.toUpperCase(), { scroll: false });
    expect(readRoute(location.hash)).toEqual({ login: false, id });
    expect(history.replaceState).toHaveBeenLastCalledWith(null, "", "#" + chat);
    router.push("/chat", { scroll: false });
    router.push("/chat");
    expect(history.pushState).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.flat()).toEqual([
      "#/login",
      "#" + login,
      "#/chat",
      "#" + chat,
      "#/chat",
    ]);
    expect(location.href).toBe("https://best.invalid/#/chat");
  });

  it.each([
    "https://outside.invalid",
    "//outside.invalid",
    "/chat/../login",
    "/chat/invalid",
    "/chat/" + id + "\n",
    "/chat/" + id + "?next=/login",
    "/chat/\\outside.invalid",
    "/chat/%2Foutside.invalid",
  ])("rejects %s for navigation and login returns", (path) => {
    const { router, history, update, location } = setup("#" + chat);
    const redirect = "/login?returnTo=" + encodeURIComponent(path);
    router.push(path);
    router.replace(redirect);
    expect(history.pushState).not.toHaveBeenCalled();
    expect(history.replaceState).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(location.hash).toBe("#" + chat);
    expect(readRoute("#" + redirect)).toEqual({ login: true, search: "" });
  });

  it.each([
    "%",
    "%2Flogin",
    "%252Fchat",
    "%2Fchat&returnTo=%2Fchat",
    "%2Fchat#fragment",
  ])("drops malformed or ambiguous login queries: %s", (value) => {
    const path = "/login?returnTo=" + value;
    const { router, update } = setup();
    expect(readRoute("#" + path)).toEqual({ login: true, search: "" });
    router.push(path);
    expect(update).not.toHaveBeenCalled();
  });
});
