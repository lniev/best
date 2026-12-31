import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  BrowserMenu,
  type Library,
} from "../../../../../src/renderer/src/workbench/browser-menu";

const library: Library = {
  proxy: { mode: "system", server: "", rules: [] },
  history: [
    { url: "https://example.test/docs", title: "示例文档", at: 1700000000000 },
  ],
  bookmarks: [
    { url: "https://example.test/bookmark", title: "示例收藏", at: 1700000000000 },
  ],
  downloads: [],
};

const base = {
  library,
  zoom: 1,
  canZoom: true,
  canFind: true,
  canReload: true,
  canDevTools: true,
  committedUrl: "https://example.test/docs",
  showPick: true,
  canPick: true,
  onPick: vi.fn(),
  onReview: vi.fn(),
  onNewPrivate: vi.fn(),
  onFind: vi.fn(),
  onZoom: vi.fn(),
  onHardReload: vi.fn(),
  onDevTools: vi.fn(),
  onOpenExternal: vi.fn(),
  onCopyUrl: vi.fn(),
  onDebug: vi.fn(),
  onExtensions: vi.fn(),
  onSettings: vi.fn(),
  onCommand: vi.fn(),
  onDownload: vi.fn(),
  onOpen: vi.fn(),
  onRemoveBookmark: vi.fn(),
  onClose: vi.fn(),
  onRetry: vi.fn(),
  error: false,
};

function markup(extra: Partial<ComponentProps<typeof BrowserMenu>>) {
  return renderToStaticMarkup(<BrowserMenu {...base} {...extra} />);
}

it("renders the single-column browser menu groups in the main panel", () => {
  const html = markup({});
  expect(html).toContain('role="menu"');
  for (const label of [
    "新建无痕页",
    "复制网址",
    "调试面板",
    "选择网页元素",
    "提出修改要求",
    "在页面中查找",
    "缩放",
    "100%",
    "硬刷新",
    "打开浏览器开发工具",
    "在默认浏览器中打开",
    "扩展程序",
    "收藏夹",
    "下载",
    "历史记录",
    "浏览器设置…",
  ]) expect(html).toContain(label);
  expect(html).not.toContain("正在读取浏览数据");
});

it("omits library and extension entries in private mode", () => {
  const html = markup({
    privateMode: true,
    library: undefined,
    zoom: 1.25,
    onNewPrivate: undefined,
  });
  for (const label of [
    "扩展程序", "收藏夹", "下载", "历史记录", "新建无痕页",
    "调试面板", "提出修改要求",
  ]) {
    expect(html).not.toContain(label);
  }
  expect(html).toContain("125%");
  expect(html).toContain("在页面中查找");
  expect(html).toContain("浏览器设置…");
  expect(html).toContain("在默认浏览器中打开");
});

it("offers stop and cancel actions while inspection tools are active", () => {
  const html = markup({ debugging: true, reviewActive: true, picking: true });
  for (const label of ["关闭调试面板", "取消选取修改元素", "取消选取网页元素"])
    expect(html).toContain(label);
});

it("renders history and its empty/error states inside the same menu", () => {
  const history = markup({ initialPanel: "history" });
  expect(history).toContain("历史记录");
  expect(history).toContain("清空");
  expect(history).toContain("示例文档");
  expect(history).toContain("返回浏览器菜单");

  const error = markup({ initialPanel: "history", error: true });
  expect(error).toContain("无法读取浏览器数据。");
  expect(error).toContain("重试");

  const empty = markup({ initialPanel: "bookmarks", library: { ...library, bookmarks: [] } });
  expect(empty).toContain("收藏夹");
  expect(empty).toContain("暂无收藏");
});
