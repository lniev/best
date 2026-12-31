import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SidebarBrowser } from "../../../../../src/renderer/src/workbench/sidebar-browser";
import { ToolPane } from "../../../../../src/renderer/src/workbench/tool-pane";

vi.mock(import("../../../../../src/renderer/src/workbench/sidebar-browser"), async (load) => ({
  ...await load(),
  SidebarBrowser: vi.fn(() => <div />),
}));

type Props = ComponentProps<typeof ToolPane>;
function browser(overrides: Partial<Props> = {}) {
  const focused = {
    id: "a", name: "A", authorized: true, kind: "folder", lastOpenedAt: 1, favorite: false,
  } as const;
  const props = {
    tab: { kind: "browser", projectId: "a", id: "page", restoreId: "page" },
    snapshot: { projects: [focused] }, focused,
    current: { kind: "local", projectId: "a", conversationId: "thread" },
    live: true, shown: true, primary: true, blocked: false,
    dockIntent: "review",
    textQuote: vi.fn(), onReview: vi.fn(), onOpenBrowserSettings: vi.fn(),
    ...overrides,
  } as Props;
  renderToStaticMarkup(<ToolPane {...props} />);
  expect(props.textQuote).not.toHaveBeenCalled();
  expect(props.onReview).not.toHaveBeenCalled();
  expect(props.onOpenBrowserSettings).not.toHaveBeenCalled();
  return vi.mocked(SidebarBrowser).mock.calls.at(-1)![0];
}

it("reconnects a docked page with a menu hint, without navigation or a chat action", () => {
  const props = browser();
  expect(props).toMatchObject({ pageId: "page", restoreId: "page", dockIntent: "review" });
  expect(props.initialUrl).toBeUndefined();
  expect(props.onQuote).toBeDefined();
  expect(props.onReview).toBeDefined();
  expect(props.onOpenBrowserSettings).toBeDefined();
  expect(browser({ primary: false }).dockIntent).toBeUndefined();
});

it("does not hand an inactive or foreign browser callbacks for the current chat", () => {
  for (const props of [
    browser({ live: false }),
    browser({ current: { kind: "local", projectId: "b", conversationId: "other" } }),
    browser({ focused: undefined }),
  ]) {
    expect(props.dockIntent).toBeUndefined();
    expect(props.onQuote).toBeUndefined();
    expect(props.onReview).toBeUndefined();
  }
});
