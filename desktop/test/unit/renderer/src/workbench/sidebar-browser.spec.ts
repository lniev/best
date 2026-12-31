import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { LocalAgentBridge } from "@best/desktop-sdk";
import { browserAddress, SidebarBrowser } from "../../../../../src/renderer/src/workbench/sidebar-browser";

it.each([false, true])("keeps the idle address bar compact (private=%s)", (privateMode) => {
  const html = renderToStaticMarkup(createElement(SidebarBrowser, {
    active: true, privateMode, pageId: "example", bridge: {} as LocalAgentBridge,
    onReview: async () => true, onQuote: () => {},
  }));
  const bar = html.match(/<form[^>]*aria-label="浏览器导航".*?<\/form>/s)?.[0] ?? "";
  expect([...bar.matchAll(/<(?:button|input)\b[^>]*aria-label="([^"]+)"/g)].map((match) => match[1]))
    .toEqual(["后退", "前进", "刷新网页", "浏览器地址", ...(privateMode ? [] : ["收藏当前页"]), "更多"]);
  expect(html).not.toContain("网页控制状态");
});

it("opens local development addresses over HTTP and ordinary domains over HTTPS", () => {
  expect(browserAddress("localhost:3000")).toBe("http://localhost:3000/");
  expect(browserAddress("127.0.0.1:5173/a")).toBe("http://127.0.0.1:5173/a");
  expect(browserAddress("[::1]:8080")).toBe("http://[::1]:8080/");
  expect(browserAddress(" example.test:444/a?b=1#c ")).toBe(
    "https://example.test:444/a?b=1#c",
  );
  expect(browserAddress("https://localhost:3000")).toBe("https://localhost:3000/");
});

it("does not turn invalid input, credentials or non-web schemes into navigation", () => {
  for (const value of [
    "search phrase",
    "file:///tmp/a.txt",
    "javascript:alert(1)",
    "mailto:test@example.test",
    "ftp://example.test",
    "https://user:pass@example.test",
    "https://example.test/" + "字".repeat(1000),
  ])
    expect(browserAddress(value)).toBeUndefined();
});
