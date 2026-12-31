import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

register("../local-workspace-loader.mjs", import.meta.url);
const { TerminalFrame, TerminalServiceRow } =
  await import("../../../../src/_components/tools/terminal.tsx");

function unexpected() {
  assert.fail("rendering must not send a terminal or service operation");
}

function frame(props: Partial<ComponentProps<typeof TerminalFrame>>) {
  return renderToStaticMarkup(
    createElement(TerminalFrame, {
      title: "项目",
      mode: "terminal",
      phase: "running",
      onModeChange: unexpected,
      onStart: unexpected,
      onStop: unexpected,
      services: "服务记录",
      ...props,
    }, createElement("pre", null, "shell <output>")),
  );
}

test("service mode keeps the terminal host but exposes only the active panel and permitted controls", () => {
  const html = frame({ mode: "services", onClose: unexpected });
  const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
  assert.equal(tabs.length, 2);
  assert.match(tabs[0], /aria-selected="false"/);
  assert.match(tabs[1], /aria-selected="true"/);
  assert.match(tabs[1], /tabindex="0"/i);
  assert.match(html, /<div[^>]*hidden=""[^>]*><pre[^>]*>shell &lt;output&gt;<\/pre>/);
  assert.match(html, /服务记录/);
  assert.match(html, /折叠终端/);
  assert.doesNotMatch(html, /aria-label="终止"/);

  const locked = frame({ mode: "services", authorized: false });
  assert.match(locked, /请先授权/);
  assert.doesNotMatch(locked, /服务记录|启动终端|重新启动/);
  assert.doesNotMatch(frame({ phase: "idle", authorized: false }), /启动终端/);
});

test("stop, pending and exit states keep their own actions and conclusion", () => {
  const running = frame({});
  assert.match(running, /aria-label="终止"/);
  assert.doesNotMatch(running, /折叠终端|重新启动|服务记录/);
  const stopping = frame({ phase: "stopping" });
  assert.match(stopping, /<button(?=[^>]*aria-label="正在终止")(?=[^>]*disabled="")[^>]*>/);
  const failed = frame({ phase: "exited", exitCode: 7 });
  assert.match(failed, /data-phase="failed"[^>]*>退出码 7/);
  assert.match(failed, /aria-label="重新启动"/);
  assert.doesNotMatch(frame({ phase: "exited", exitCode: 0 }), /data-phase="failed"/);
});

test("external executables are distinct from approved start commands and preserve literal text", () => {
  const service = {
    name: "项目预览", state: "occupied", port: 4173, cwd: "project", command: "serve <file>",
  } as const;
  const render = (source: "managed" | "external") => renderToStaticMarkup(
    createElement(TerminalServiceRow, { service: { ...service, source } }),
  );
  assert.match(render("external"), /端口 4173.*端口被占用.*外部进程.*可执行文件 · serve &lt;file&gt;/);
  assert.match(render("managed"), /已登记.*启动命令 · serve &lt;file&gt;/);
});
