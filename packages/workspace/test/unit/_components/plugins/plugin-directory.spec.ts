import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement, useRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  parsePluginBinding,
  legacyPluginCatalogSnapshot,
  type PluginReadDeclaration,
  type PluginCatalogSnapshotV2,
  pluginPackageSummary,
  validatePluginPackage,
  type StaticPluginInstallation,
  type PluginCatalogSnapshot,
  type PluginList,
} from "@best/contracts";
import { createWorkspaceApi, WorkspaceApiContext } from "../../../../src/api";
import { createWorkspaceClients } from "../../../../src/clients";
import type { PluginManagement } from "../../../../src/_components/plugins/plugin-management";

import {
  pluginDirectoryNotice,
  type PluginImportPreview,
} from "../../../../src/_lib/plugin-import";
import {
  filterPlugins,
  validatePlugin,
} from "../../../../src/_components/plugins/plugin-form";

register("../skills/skill-directory-loader.mjs", import.meta.url);
const { usePluginDirectory } =
  await import("../../../../src/_components/plugins/plugin-directory.tsx");
const { PluginDialog } =
  await import("../../../../src/_components/plugins/plugin-dialog.tsx");
const item = {
  installationId: crypto.randomUUID(),
  binding: parsePluginBinding("https://calendar.example.org/month")!,
  version: 1,
  enabled: true,
  name: "<日历>",
  icon: "calendar",
} as const;
const disabled = {
  ...item,
  name: "周历",
  installationId: crypto.randomUUID(),
  enabled: false,
  icon: null,
  binding: parsePluginBinding("https://calendar.example.org/week")!,
};
const data: PluginList = {
  userId: 101,
  catalogVersion: 5,
  pinsVersion: 3,
  list: [item, disabled],
  pinnedIds: [item.installationId, disabled.installationId],
};
function unexpected(): never {
  assert.fail("render dispatched a plugin action");
}
const management: PluginManagement = {
  data,
  error: null,
  busy: false,
  loading: false,
  refresh: unexpected,
  create: unexpected,
  replace: unexpected,
  remove: unexpected,
  setEnabled: unexpected,
  setPinned: unexpected,
  reorder: unexpected,
  open: unexpected,
  packageSupported: true,
  previewPackage: unexpected,
  cancelPackage: unexpected,
  installPackage: unexpected,
  upgradePackage: unexpected,
};

function Directory({ state }: { state: PluginManagement }) {
  const directory = usePluginDirectory("101", useRef(null), state);
  return directory
    ? createElement(
        "div",
        null,
        createElement(
          "section",
          { "data-count": directory.count },
          directory.actions,
          directory.content,
        ),
        createElement(
          "section",
          { "data-count": directory.apps?.count },
          directory.apps?.actions,
          directory.apps?.content,
        ),
      )
    : null;
}
function render(patch: Partial<PluginManagement> = {}) {
  const { auth, query } = createWorkspaceClients();
  try {
    return renderToStaticMarkup(
      createElement(
        WorkspaceApiContext.Provider,
        { value: createWorkspaceApi(auth) },
        createElement(Directory, { state: { ...management, ...patch } }),
      ),
    );
  } finally {
    auth.dispose();
    query.clear();
  }
}

test("the catalog keeps canonical addresses as plain text and only enabled apps have open actions", () => {
  const html = render();
  assert.match(
    html,
    /打开应用：&lt;日历&gt; · https:\/\/calendar.example.org\/month/,
  );
  assert.match(html, /编辑应用：周历/);
  assert.doesNotMatch(html, /打开应用：周历|<日历>|<img|<iframe|href=|src=/);
  assert.equal(html.match(/已固定/g)?.length, 1);
  assert.equal(html.match(/已停用/g)?.length, 1);
  assert.equal(render({ data: { ...data, userId: 202 } }), "");
});

test("loading, empty, failed and retained snapshots remain distinct", () => {
  assert.match(render({ loading: true, data: null }), /正在加载应用/);
  assert.match(
    render({ data: { ...data, list: [], pinnedIds: [] } }),
    /还没有应用/,
  );
  const failed = render({ error: "加载失败", data: null });
  assert.match(failed, /加载失败.*重试/);
  assert.doesNotMatch(failed, /还没有应用|正在加载应用/);
  assert.match(render({ error: "刷新失败" }), /刷新失败.*重试.*打开应用/);
});

test("the application drawer keeps its submit button tied to the editable form", () => {
  const html = renderToStaticMarkup(
    createElement(PluginDialog, {
      panel: { mode: "create" },
      management,
      data,
      close: unexpected,
      saved: unexpected,
    }),
  );
  const form = html.match(/<form[^>]* id="([^"]+)"/)?.[1];
  assert.ok(form);
  assert.match(html, /data-size="drawer"/);
  assert.match(html, /aria-label="关闭应用编辑器"/);
  assert.match(html, /<button[^>]*type="submit"[^>]*>保存<\/button>/);
  assert.ok(html.includes('form="' + form + '"'));
  assert.doesNotMatch(html, /<iframe|href=|src=/);
});

test("stale edit and removal retain the original address but cannot commit over another version", () => {
  for (const mode of ["edit", "remove"] as const) {
    const newer = { ...data, list: [{ ...item, version: 2, name: "更新" }] };
    const html = renderToStaticMarkup(
      createElement(PluginDialog, {
        panel: { mode, item },
        management: { ...management, data: newer },
        data: newer,
        close: unexpected,
        saved: unexpected,
      }),
    );
    assert.match(html, /calendar.example.org\/month/);
    assert.match(html, /应用已更改或移除/);
    assert.match(html, /disabled=""[^>]*>(确认移除|保存)</);
    assert.doesNotMatch(html, /更新/);
  }
});

const { PackageDialog, packageSubmission } =
  await import("../../../../src/_components/plugins/package-dialog.tsx");
const { PackagePreview } =
  await import("../../../../src/_components/plugins/package-preview.tsx");

test("only a confirmed upgrade waiting for local work promises no transfer and returns to tasks", () => {
  const management = { waitingForLocalTasks: true };
  assert.equal(packageSubmission({ phase: "choose" }, management), null);
  assert.equal(packageSubmission({ phase: "reading" }, management), null);
  const waiting = packageSubmission(
    { phase: "sending", upgrade: true },
    management,
  );
  assert.ok(waiting?.waiting);
  assert.equal(waiting.heading, "等待本机任务结束");
  assert.match(
    waiting.message,
    /升级文件尚未发送.*不会停止原任务.*重新选择插件包并确认升级/,
  );
  assert.match(waiting.action, /停止升级等待.*返回处理任务/);
});

test("ordinary installs, absent status and a drained upgrade preserve the receipt warning", () => {
  const stage = { phase: "sending", upgrade: true } as const;
  for (const status of [
    packageSubmission(stage, {}),
    packageSubmission(stage, { waitingForLocalTasks: false }),
    packageSubmission(
      { ...stage, upgrade: false },
      { waitingForLocalTasks: true },
    ),
  ]) {
    assert.equal(status?.waiting, false);
    assert.equal(status.heading, "正在提交插件包");
    assert.match(status.message, /无法撤回已送达的内容.*刷新目录核对结果/);
    assert.doesNotMatch(status.message, /尚未发送|不会上传|停止原任务/);
    assert.equal(status.action, "停止等待");
  }
});

const pack: StaticPluginInstallation = {
  installationId: crypto.randomUUID(),
  version: 3,
  icon: null,
  enabled: true,
  source: "directory",
  name: "计数",
  pluginId: "word-count",
  packageVersion: "1.0.0",
  packageDigest: "1".repeat(64),
  revisionId: crypto.randomUUID(),
  kind: "app",
  sidebarView: "main",
  openViews: ["main"],
  requestedPermissions: [],
  unsupported: [],
  removing: false,
};
const mixed: PluginCatalogSnapshot = {
  ...data,
  list: [pack, item],
  pinnedIds: [pack.installationId],
};

test("the mixed catalog searches package IDs without reading URL fields or allowing duplicate web apps", () => {
  const html = render({ data: mixed });
  const [packages, urls] = html.split("</section>");
  assert.match(packages, /data-count="0"[\s\S]*导入插件包[\s\S]*还没有插件/);
  assert.doesNotMatch(packages, /添加应用/);
  assert.doesNotMatch(packages, /计数/);
  assert.doesNotMatch(packages, /日历/);
  assert.match(
    urls,
    /data-count="2"[\s\S]*添加应用[\s\S]*我的应用[\s\S]*打开应用：计数/,
  );
  assert.match(urls, /打开应用：&lt;日历&gt;/);
  assert.match(html, /打开应用：计数 · 静态包 · 1\.0\.0 · word-count/);
  assert.match(html, /打开应用：&lt;日历&gt;/);
  assert.doesNotMatch(html, /编辑应用：计数|独立打开|<iframe/);
  assert.deepEqual(filterPlugins(mixed.list, " COUNT "), [pack]);
  assert.deepEqual(filterPlugins(mixed.list, "calendar"), [item]);
  assert.equal(
    validatePlugin({ name: "重复", url: item.binding.url }, mixed).input,
    undefined,
  );
  assert.equal(
    validatePlugin({ name: "新建", url: disabled.binding.url }, mixed).input
      ?.url,
    disabled.binding.url,
  );
  assert.equal(render({ data: { ...mixed, userId: 222 } }), "");
});

test("dual package renders in both sections independently", () => {
  const dual = { ...pack, kind: "hybrid" as const, enabled: false };
  const data = { ...mixed, list: [dual], pinnedIds: [] };
  const result = render({ data });
  const sections = result.split("</section>").slice(0, 2);
  assert.equal(sections.length, 2);
  for (const section of sections) {
    assert.match(section, /计数/);
    assert.match(section, /已停用/);
    assert.match(section, /data-count="1"/);
    assert.doesNotMatch(section, /打开应用：计数/);
  }
  const empty = render({ data: { ...data, list: [] } });
  const emptySections = empty.split("</section>").slice(0, 2);
  assert.equal(emptySections.length, 2);
  for (const section of emptySections) {
    assert.match(section, /data-count="0"/);
    assert.doesNotMatch(section, /计数/);
  }
});

function renderPackage(
  panel: Parameters<typeof PackageDialog>[0]["panel"],
  data: PluginCatalogSnapshot = mixed,
  supported = true,
) {
  return renderToStaticMarkup(
    createElement(PackageDialog, {
      panel,
      management: { ...management, data, packageSupported: supported },
      data,
      close: unexpected,
      open: unexpected,
      saved: unexpected,
    }),
  );
}

test("directory notices and the selection limits precede the picker and unsupported hosts remain preview-only", () => {
  const html = renderPackage({ mode: "import" }, mixed, false);
  assert.ok(html.includes(pluginDirectoryNotice));
  assert.ok(html.indexOf(pluginDirectoryNotice) < html.indexOf("选择目录"));
  assert.match(html, /64 个文件.*1 MiB.*512 KiB.*32 KiB/);
  assert.doesNotMatch(html, /type="file"|确认上传|<iframe/);
  assert.match(html, /仅可预览/);
  const catalog = render({ data: mixed, packageSupported: false });
  assert.match(catalog, /查看应用：计数/);
  assert.doesNotMatch(catalog, /打开应用：计数/);
  assert.match(catalog, /打开应用：&lt;日历&gt;/);
});

test("legacy views require a choice, while disabled or stale installations expose no active view buttons", () => {
  const legacy: StaticPluginInstallation = {
    ...pack,
    kind: "legacy",
    sidebarView: null,
    openViews: ["main", "extra"],
  };
  const catalog = { ...mixed, list: [legacy], pinnedIds: [] };
  const html = renderPackage({ mode: "details", item: legacy }, catalog);
  assert.match(html, /不能固定.*打开 main.*打开 extra/);
  assert.doesNotMatch(html, /编辑应用|独立打开|disabled=""/);
  assert.doesNotMatch(render({ data: catalog }), /已固定|打开应用：计数/);
  for (const row of [
    { ...legacy, enabled: false },
    { ...legacy, revisionId: crypto.randomUUID() },
  ]) {
    const page = renderPackage(
      { mode: "details", item: legacy },
      { ...catalog, list: [row] },
    );
    assert.match(page, /disabled=""[^>]*>打开 main/);
  }
});

test("cleanup only exposes retry and a stale confirmation cannot remove a replacement", () => {
  const removing = { ...pack, enabled: false, removing: true, version: 4 };
  const catalog = { ...mixed, list: [removing], pinnedIds: [] };
  assert.match(render({ data: catalog }), /重试清理.*清理中/);
  assert.doesNotMatch(render({ data: catalog }), /打开应用：计数|已卸载/);
  assert.match(
    renderPackage({ mode: "uninstall", item: removing }, catalog),
    /重试清理.*不会删除本机目录/,
  );
  assert.match(
    renderPackage({ mode: "uninstall", item: pack }, catalog),
    /安装状态已变化.*disabled=""[^>]*>确认卸载/,
  );
});

async function hostedPreview(
  kind: "chat" | "app" | "hybrid",
  previous: StaticPluginInstallation | null = null,
): Promise<PluginImportPreview> {
  const page = (id: string) => ({
    id,
    surface: "workspace",
    kind: "page",
    source: { type: "bundle", path: "ui/index.html" },
  });
  const chat = kind !== "app";
  const target = "math.squares";
  const manifest = {
    schemaVersion: 1,
    id: pack.pluginId,
    name: "计算助手",
    packageVersion: "2.0.0",
    sdkMajor: 1,
    hostedOperations: [{ target, ...(chat && { progressView: "card" }) }],
    entrypoints: {
      ...(kind !== "chat" && {
        sidebar: { view: kind === "app" ? "calc" : "home" },
      }),
      ...(chat && { chat: { panels: ["calc"], cards: ["card"] } }),
    },
    views: [
      page("calc"),
      ...(kind === "hybrid" ? [page("home")] : []),
      ...(chat
        ? [
            {
              id: "card",
              surface: "message",
              kind: "declarative",
              component: "taskCard",
              openView: "calc",
            },
          ]
        : []),
    ],
    permissions: [
      ...["services.call", "tasks.observe", "tasks.readResult"].map(
        (action) => ({ view: "calc", action, target }),
      ),
      ...(chat ? [{ view: "card", action: "views.open", target: "calc" }] : []),
    ],
  };
  const { files: _files, ...verified } = await validatePluginPackage(
    [
      ["plugin.json", JSON.stringify(manifest)],
      ["ui/index.html", "<p>SECRET_BODY</p>"],
    ].map(([path, text]) => ({
      path,
      kind: "file" as const,
      bytes: new TextEncoder().encode(text),
    })),
  );
  return {
    ...verified,
    source: "directory",
    userId: data.userId,
    catalogVersion: data.catalogVersion,
    previous,
    losesPin: !!previous?.sidebarView && !verified.sidebar,
    blocked: null,
  };
}

test("chat-only packages show details and an explicit chat route without main or pin controls", async () => {
  const preview = await hostedPreview("chat");
  const item = { ...pack, ...pluginPackageSummary(preview) };
  const catalog = { ...mixed, list: [item], pinnedIds: [] };
  const html = render({ data: catalog });
  assert.match(html, /查看插件：计算助手 · 聊天插件 · 从聊天使用/);
  assert.doesNotMatch(html, /打开插件|选择入口|已固定/);
  const details = renderPackage({ mode: "details", item }, catalog);
  const page = renderToStaticMarkup(
    createElement(PackagePreview, { preview, pinned: false }),
  );
  for (const text of [details, page]) {
    assert.match(text, /聊天面板.*聊天中主动选择.*任务卡.*card → 面板 calc/);
    assert.match(
      text,
      /启用都不会授予权限.*本机未配置平方计算.*发起平方计算.*查看任务进度.*读取任务结果.*打开指定视图/,
    );
    assert.doesNotMatch(
      text,
      /工作区入口|固定|旧版|不可用视图|暂不可用|均不授权|已获准|打开 calc|SECRET_BODY/,
    );
  }
  assert.match(page, /calc → ui\/index.html/);
  assert.equal(render({ data: { ...catalog, userId: 999 } }), "");
});

test("a hybrid may have a plain home and a separate controlled panel, while an app exposes no chat path", async () => {
  for (const kind of ["hybrid", "app"] as const) {
    const preview = await hostedPreview(kind);
    const item = { ...pack, ...pluginPackageSummary(preview) };
    const catalog = { ...mixed, list: [item] };
    const details = renderPackage({ mode: "details", item }, catalog);
    const page = renderToStaticMarkup(
      createElement(PackagePreview, {
        preview,
        pinned: false,
        hostedTargets: ["math.squares"],
      }),
    );
    assert.match(page, /可固定到侧栏.*本机已配置平方计算，使用时仍需核对权限/);
    assert.doesNotMatch(page, /已授权|不可用视图|暂不可用/);
    const rendered = render({ data: catalog });
    assert.match(rendered, /打开应用：计算助手/);
    if (kind === "hybrid") assert.match(rendered, /查看插件：计算助手/);
    else assert.doesNotMatch(rendered, /查看插件：计算助手/);
    const unsupported = render({ data: catalog, packageSupported: false });
    assert.doesNotMatch(unsupported, /打开应用：计算助手/);
    if (kind === "hybrid") {
      assert.match(details, /此扩展同时显示在.*启用状态、授权和卸载操作共用/);
      assert.match(details, /打开 home.*聊天面板.*任务卡/);
      assert.doesNotMatch(details, /打开 calc/);
      assert.deepEqual(item.sdk?.views, ["calc"]);
    } else {
      assert.doesNotMatch(details, /此扩展同时显示在/);
      assert.match(details, /打开 calc/);
      assert.doesNotMatch(details, /聊天面板|任务卡/);
    }
  }
});

test("upgrade compares card mapping, panel, scope and action triples including a lost pin and both digests", async () => {
  const previous: StaticPluginInstallation = {
    ...pack,
    kind: "hybrid",
    sdk: {
      sdkMajor: 1,
      views: ["main"],
      chatPanels: ["main"],
      taskCards: [{ target: "math.squares", view: "card", openView: "main" }],
    },
    requestedPermissions: [
      ...["services.call", "tasks.observe", "tasks.cancel"].map((action) => ({
        view: "main",
        action,
        target: "math.squares",
      })),
      { view: "card", action: "views.open", target: "main" },
    ],
    unsupported: ["files"],
  };
  const preview = await hostedPreview("chat", previous);
  const html = renderToStaticMarkup(
    createElement(PackagePreview, { preview, pinned: true }),
  );
  assert.match(html, /混合插件 → 聊天插件.*移除可用入口.*侧栏入口.*main → 无/);
  assert.match(
    html,
    /新增受控页面.*calc.*移除受控页面.*main.*新增聊天面板.*移除聊天面板.*新增任务卡关联.*card → 面板 calc.*移除任务卡关联.*card → 面板 main/,
  );
  assert.match(
    html,
    /新增权限申请.*calc · services.call.*读取任务结果.*card · views.open → calc.*移除权限申请.*main · services.call.*取消任务.*card · views.open → main/,
  );
  assert.match(
    html,
    /移除不支持的功能.*文件读取.*将取消固定.*不会沿用旧版授权/,
  );
  assert.ok(
    html.includes(previous.packageDigest) && html.includes(preview.digest),
  );
});

test("read-only upgrade comparison renders actual paths, rejected grants and loss of a pin without executable markup", async () => {
  const page = {
    surface: "workspace",
    kind: "page",
    source: { type: "bundle", path: "ui/demo.html" },
  };
  const manifest = {
    schemaVersion: 1,
    id: pack.pluginId,
    name: "<示例>",
    packageVersion: "1.2.0",
    views: [
      { id: "next", ...page },
      { id: "denied", ...page },
    ],
    permissions: [{ view: "denied", action: "views.open", target: "next" }],
  };
  const files = [
    ["plugin.json", JSON.stringify(manifest)],
    ["ui/demo.html", "<p>PRIVATE_CONTENT</p>"],
  ].map(([path, text]) => ({
    path,
    bytes: new TextEncoder().encode(text),
    kind: "file" as const,
  }));
  const { files: bytes, ...result } = await validatePluginPackage(files);
  const preview: PluginImportPreview = {
    ...result,
    source: "directory",
    userId: data.userId,
    catalogVersion: data.catalogVersion,
    previous: pack,
    losesPin: true,
    blocked: null,
  };
  const html = renderToStaticMarkup(
    createElement(PackagePreview, { preview, pinned: true }),
  );
  assert.match(html, /&lt;示例&gt;.*1.2.0.*来源未经认证.*1.0.0/);
  assert.match(
    html,
    /新增可用入口.*next.*移除可用入口.*main.*新增权限申请.*denied · views.open → next.*将取消固定/,
  );
  assert.match(html, /不可用视图.*denied.*均不授权/);
  for (const { path, size } of bytes) {
    assert.ok(html.includes(path));
    assert.ok(html.includes(size + " B"));
  }
  assert.ok(html.includes(result.totalBytes + " B"));
  assert.doesNotMatch(
    html,
    /PRIVATE_CONTENT|<示例>|<iframe|<script|href=|src=/,
  );
});

const declaration = {
  kind: "remote-read",
  version: 1,
  mcp: [
    { id: "calendar", label: "本人日历", transport: "remote" },
    { id: "team", label: "团队日历", transport: "remote" },
  ],
  tools: [
    { id: "personal", name: "list_events", binding: "calendar" },
    { id: "shared", name: "list_shared", binding: "team" },
  ],
  chatTools: ["shared", "personal"],
} satisfies PluginReadDeclaration;

test("only a matching management snapshot enables imports and reveals declarations in details", () => {
  const registered = {
    ...pack,
    kind: "hybrid" as const,
    readDeclaration: declaration,
  };
  const catalogV2: PluginCatalogSnapshotV2 = {
    ...mixed,
    protocolVersion: 2,
    list: [registered],
  };
  const data = legacyPluginCatalogSnapshot(catalogV2);
  const details = (snapshot: PluginManagement["catalogV2"]) =>
    renderToStaticMarkup(
      createElement(PackageDialog, {
        panel: {
          mode: "details",
          item: data.list[0] as StaticPluginInstallation,
        },
        management: { ...management, data, catalogV2: snapshot },
        data,
        close: unexpected,
        open: unexpected,
        saved: unexpected,
      }),
    );
  for (const snapshot of [
    null,
    undefined,
    { ...catalogV2, userId: 202 },
    { ...catalogV2, catalogVersion: 6 },
    { ...catalogV2, pinsVersion: 4 },
  ]) {
    assert.match(
      render({ data, catalogV2: snapshot }),
      /<[^>]*disabled=""[^>]*aria-label="导入插件包"[^>]*>[\s\S]*查看插件：计数[\s\S]*打开应用：计数/,
    );
    assert.doesNotMatch(
      details(snapshot),
      /本人日历|团队日历|暂不支持未适配的聊天入口/,
    );
  }
  assert.doesNotMatch(
    render({ data, catalogV2 }).split("导入插件包")[0],
    /disabled=""/,
  );
  assert.match(render({ data, catalogV2 }), /混合插件 · 含只读工具声明/);
  const html = details(catalogV2);
  assert.match(
    html,
    /本人日历.*calendar.*list_events.*personal.*团队日历.*team.*list_shared.*shared.*聊天中申请使用的工具.*shared、personal/,
  );
  assert.doesNotMatch(
    html,
    /暂不支持|remote-read|已绑定|已授权|[0-9a-f]{8}-[0-9a-f]{4}-/,
  );
  assert.doesNotMatch(
    details({
      ...catalogV2,
      list: [{ ...registered, revisionId: crypto.randomUUID() }],
    }),
    /本人日历/,
  );
});

test("a read declaration is shown separately from grants and never listed as an unavailable chat tool", async () => {
  const base = await hostedPreview("hybrid");
  const preview: PluginImportPreview = {
    ...base,
    readSupport: "remote-read-v1",
    readDeclaration: declaration,
    manifest: {
      ...base.manifest,
      entrypoints: {
        ...base.manifest.entrypoints,
        chat: {
          ...base.manifest.entrypoints?.chat,
          tools: declaration.chatTools,
        },
      },
    },
  };
  const show = (preview: PluginImportPreview) =>
    renderToStaticMarkup(
      createElement(PackagePreview, { preview, pinned: false }),
    );
  const html = show(preview);
  assert.match(
    html,
    /只读工具声明.*不会自动绑定服务、启用或调用工具.*逐项许可.*启用后，调用工具和把结果发给模型时无需再次确认/,
  );
  assert.doesNotMatch(html, /聊天入口暂不可用|remote-read|旧版的服务绑定/);
  const previous = { ...pack, readDeclaration: declaration };
  assert.match(
    show({ ...preview, previous }),
    /声明无变化.*旧版的服务绑定和工具许可全部失效.*本人日历/,
  );
  const changed = show({
    ...preview,
    previous,
    readDeclaration: {
      ...declaration,
      mcp: [{ ...declaration.mcp[0], label: "新日历" }, declaration.mcp[1]],
    },
  });
  assert.match(changed, /旧版只读工具声明.*本人日历.*失效.*新日历/);
  const removed = show({ ...base, previous, readSupport: "none-v1" });
  assert.match(
    removed,
    /移除只读工具声明.*本人日历.*团队日历.*失效.*新版不再申请.*个人连接和其他插件不受影响/,
  );
  assert.doesNotMatch(removed, /none-v1|这里只登记/);
});

test("submitted packages explain original receipt recovery without implying another upload", () => {
  assert.match(
    packageSubmission({ phase: "sending", upgrade: true }, {})!.message,
    /只查询原操作回执，不会自动重新提交/,
  );
});

test("a replaced installation is never labelled current in an open upgrade drawer", () => {
  const html = renderPackage(
    { mode: "import", item: pack },
    {
      ...mixed,
      list: [
        { ...pack, version: pack.version + 1, revisionId: crypto.randomUUID() },
      ],
    },
  );
  assert.match(html, /目录或安装已变化/);
  assert.doesNotMatch(html, /当前为/);
});
