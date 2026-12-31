import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { LocalPanel } from "../../../../../src/renderer/src/local-plugins/panel";
import type { Catalog, PanelState } from "../../../../../src/renderer/src/local-plugins/client";
const data: Catalog = {
  n: 1,
  items: [
    { row: 5, name: "<img>应用", version: "1.0", enabled: true, sidebar: true },
    { row: 7, name: "先显示", version: "2.0", enabled: true, sidebar: true },
  ],
  pins: [7, 5],
  tasks: [],
  install: null,
  compare: null,
  save: "save",
};
function html(state: PanelState, kind: "tasks" | "directory" = "directory") {
  return renderToStaticMarkup(
    <LocalPanel state={state} kind={kind} reconnect={vi.fn()} send={vi.fn()} />,
  );
}
it("explains missing native support without offering any side effects", () => {
  const output = html({ issue: "native" });
  expect(output).toContain("未接入受信的本机服务");
  expect(output).not.toContain("<button");
  expect(output).not.toContain("另存为");
});
it("hides unavailable actions independently while retaining local management and pin order", () => {
  const output = html({ data: { ...data, install: "issuer", compare: "launcher" } });
  expect(output).toContain("来源或签名");
  expect(output).toContain("无法安全启动");
  expect(output).not.toContain("安装或升级");
  expect(output).not.toContain(">对比文档<");
  expect(output).toContain("撤销授权");
  expect(output).toContain("上移");
  expect(output).toContain("下移");
  expect(output.indexOf("先显示")).toBeLessThan(output.indexOf("&lt;img&gt;"));
});
it("keeps step counts distinct and offers results only after successful completion", () => {
  const card = { task: 8, row: 5, seq: 7, state: "running", completed: 3, total: 3 };
  const running = html({ data: { ...data, tasks: [card] } }, "tasks");
  expect(running).toContain("已完成 3/3 步");
  expect(running).toContain("取消任务");
  expect(running).not.toContain("查看差异");
  const done = html({ data: { ...data, tasks: [{ ...card, state: "succeeded" }] } }, "tasks");
  expect(done).toContain("清除结果");
  expect(done).toContain("查看差异");
  expect(done).not.toContain("安装或升级");
});

const item = {
  row: 8,
  name: "本机示例",
  version: "1.0.0",
  enabled: true,
  sidebar: true,
  kind: "local-web",
} as const;
const web: Catalog = {
  ...data,
  items: [{ ...item, webState: "idle" }],
  pins: [],
  install: "issuer",
  compare: "launcher",
  webInstall: null,
  webOpen: null,
};

it("offers only current web operations, preserves management and does not present file controls", () => {
  const output = html({ data: web });
  for (const label of [
    "安装或升级本机应用",
    "打开应用",
    "未运行",
    "固定到顶部",
    "停用",
    "撤销授权",
    "移除",
  ])
    expect(output).toContain(label);
  expect(output).not.toMatch(/对比|文件|任务|停止服务<\/button>/);
  const disabled = html({ data: { ...web, items: [{ ...web.items[0], enabled: false }] } });
  expect(disabled).toContain("已停用");
  expect(disabled).not.toContain("打开应用");
  expect(disabled).toContain(">启用<");
});

it.each(["opening", "open"] as const)(
  "shows stop for %s without granting a new launch",
  (webState) => {
    const output = html({
      data: { ...web, webOpen: "launcher", items: [{ ...item, webState }] },
      pending: webState === "opening" ? "openWeb" : undefined,
    });
    expect(output).toContain(webState === "opening" ? "正在打开" : "运行中");
    const stop = output.match(/<button\b([^>]*)>停止服务<\/button>/)?.[1];
    expect(stop).toContain('data-slot="button"');
    expect(stop).not.toMatch(/\bdisabled(?:=|\s|$)/);
    expect(output).not.toContain(">打开应用<");
  },
);

it.each(["stopping", "blocked", undefined] as const)(
  "fails closed on state %s and missing install or open capability",
  (webState) => {
    const output = html({
      data: { ...web, webInstall: undefined, items: [{ ...item, webState }] },
    });
    expect(output).not.toMatch(/>打开应用<|>停止服务<|安装或升级本机应用|对比文档/);
    const missing = html({ data: { ...web, webOpen: undefined, webInstall: "issuer" } });
    expect(missing).not.toContain(">打开应用<");
    expect(missing).toContain("打开权限未确认");
  },
);

it("distinguishes the two installation choices and keeps a legacy reader independent", () => {
  const output = html({
    data: {
      ...data,
      webInstall: null,
      webOpen: null,
      items: [...web.items, data.items[0]],
      pins: [],
    },
  });
  expect(output).toContain("安装或升级文件服务");
  expect(output).toContain("安装或升级本机应用");
  expect(output.match(/>对比文档</g)).toHaveLength(1);
  expect(output.match(/>打开应用</g)).toHaveLength(1);
});
