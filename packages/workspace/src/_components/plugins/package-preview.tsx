import {
  PLUGIN_SQUARES_TARGET,
  pluginRevisionSummary,
  type PluginHostCall,
  type PluginPackageFeature,
  type PluginReadDeclaration,
  type PluginPackageSummary,
  type PluginPackageSdk,
  type PluginPackageEntry,
} from "@best/contracts";
import type { PluginImportPreview } from "../../_lib/plugin-import";
import type { PluginManagement } from "./plugin-management";
import { ManagementBadge } from "../management";
import styles from "./plugins.module.css";

export const kinds = {
  app: "独立应用",
  hybrid: "混合插件",
  chat: "聊天插件",
  legacy: "旧版插件",
};

const features: Record<PluginPackageFeature, string> = {
  host: "宿主版本不足",
  chat: "未适配的聊天入口",
  sdk: "宿主 SDK",
  service: "本机服务",
  deployed: "外部页面",
  declarative: "未适配的声明式卡片",
  files: "文件读取",
  skills: "技能",
  tools: "工具",
  mcp: "MCP 连接",
  permissions: "额外权限",
};

function feature(key: string) {
  return Object.hasOwn(features, key)
    ? features[key as PluginPackageFeature]
    : key;
}

type Permission = PluginPackageSummary["requestedPermissions"][number];
type Support = Pick<PluginManagement, "hostedTargets">;

const hostActions = {
  "browser.open": "打开浏览器页面",
  "browser.read": "读取浏览器页面",
  "terminal.run": "运行终端命令",
  "services.list": "查看项目开发服务",
  "services.logs": "读取开发服务日志",
  "services.restart": "重启已登记的开发服务",
  "files.list": "列出项目目录",
  "files.read": "读取项目文件",
  "files.write": "写入项目文件",
} satisfies Record<PluginHostCall["action"], string>;

function actionLabel({ action, target }: Permission) {
  switch (action) {
    case "host.call":
      return Object.hasOwn(hostActions, target)
        ? hostActions[target as keyof typeof hostActions]
        : "未支持的桌面操作";
    case "services.call":
      return target === PLUGIN_SQUARES_TARGET ? "发起平方计算" : "调用服务";
    case "tasks.observe":
      return "查看任务进度";
    case "tasks.cancel":
      return "取消任务";
    case "tasks.readResult":
      return "读取任务结果";
    case "views.open":
      return "打开指定视图";
    case "pages.open":
      return "打开页面";
    case "services.start":
      return "启动服务";
    case "files.selectRead":
      return "选择并读取文件";
    default:
      return action;
  }
}

function permissionLabel(p: Permission) {
  return (
    actionLabel(p) + "（" + p.view + " · " + p.action + " → " + p.target + "）"
  );
}

function cardLabel(card: PluginPackageSdk["taskCards"][number]) {
  return "平方计算 · " + card.view + " → 面板 " + card.openView;
}

export function Capabilities({
  sdk,
  unsupported,
  requestedPermissions,
  hostedTargets,
  panelEntries,
}: Pick<PluginPackageSummary, "sdk" | "unsupported" | "requestedPermissions"> &
  Support & {
    panelEntries?: PluginPackageEntry[];
  }) {
  const desktop = requestedPermissions.some((p) => p.action === "host.call");
  const squares = requestedPermissions.some(
    (p) => p.action === "services.call" && p.target === PLUGIN_SQUARES_TARGET,
  );
  return (
    <>
      {!!sdk?.chatPanels.length && (
        <section>
          <h2>聊天面板</h2>
          <p>启用后，请在聊天中主动选择此插件。</p>
          {sdk.chatPanels.map((id) => {
            const entry = panelEntries?.find((e) => e.view === id);
            return (
              <p className={styles.help} key={id}>
                {id}
                {entry && " → " + entry.path}
              </p>
            );
          })}
          {sdk.taskCards.map((card) => (
            <p key={card.view}>
              任务卡　{cardLabel(card)}。仅关联从聊天中发起且已受理的任务。
            </p>
          ))}
        </section>
      )}
      <section>
        <h2>权限与限制</h2>
        {sdk ? (
          <>
            <p>安装、升级和启用都不会授予权限，也不会自动运行任务。</p>
            {desktop && (
              <p className={styles.source}>
                每项权限按账号、项目和插件版本分别记住。授权后，插件可继续写入文件或运行其他命令，无需再次确认。终端可以联网、访问项目外文件。可在项目设置中撤销。
              </p>
            )}
            {squares && (
              <>
                <p>
                  任务和结果仅限本次登录在本机查看。关闭面板后，已受理的任务会继续。
                </p>
                <p className={styles.source}>
                  {hostedTargets?.includes(PLUGIN_SQUARES_TARGET)
                    ? "本机已配置平方计算，使用时仍需核对权限。"
                    : "本机未配置平方计算，暂时无法执行该任务。"}
                </p>
              </>
            )}
            <p className={styles.help}>
              申请操作的页面（SDK {sdk.sdkMajor}）　{sdk.views.join("、")}
            </p>
          </>
        ) : requestedPermissions.length ? (
          <p>此版本不支持以下申请，均不授权。</p>
        ) : (
          <p>包内页面未申请额外权限。</p>
        )}
        {!!requestedPermissions.length && (
          <ul className={styles.permissions}>
            {requestedPermissions.map((p) => (
              <li key={permissionLabel(p)}>
                {actionLabel(p)}{" "}
                <span className={styles.help}>
                  <bdi>
                    {p.view} →{" "}
                    {p.target === PLUGIN_SQUARES_TARGET && sdk
                      ? "平方计算"
                      : p.target}
                  </bdi>
                </span>
              </li>
            ))}
          </ul>
        )}
        {!!requestedPermissions.length && (
          <details className={styles.help}>
            <summary>
              核对清单中的权限申请（{requestedPermissions.length} 项）
            </summary>
            {requestedPermissions.map((p) => (
              <p key={permissionLabel(p)}>
                <bdi>
                  {p.view} · {p.action} → {p.target}
                </bdi>
              </p>
            ))}
          </details>
        )}
        {!!unsupported.length && (
          <p>暂不支持{unsupported.map(feature).join("、")}。</p>
        )}
        <p className={styles.help}>
          包内页面隔离运行，不能直接访问外网、聊天内容、本机文件或程序。
        </p>
      </section>
    </>
  );
}

function Changes({
  label,
  before,
  after,
  showUnchanged,
}: {
  label: string;
  before: string[];
  after: string[];
  showUnchanged?: boolean;
}) {
  const added = after.filter((value) => !before.includes(value));
  const removed = before.filter((value) => !after.includes(value));
  if (!added.length && !removed.length && showUnchanged)
    return <p>{label}无变化</p>;
  return (
    <>
      {!!added.length && (
        <p>
          新增{label}　<bdi>{added.join("、")}</bdi>
        </p>
      )}
      {!!removed.length && (
        <p>
          移除{label}　<bdi>{removed.join("、")}</bdi>
        </p>
      )}
    </>
  );
}

function Services({ declaration }: { declaration: PluginReadDeclaration }) {
  const { mcp, tools, chatTools } = declaration;
  return (
    <>
      {mcp.map((service) => (
        <div className={styles.service} key={service.id}>
          <p>
            <bdi>{service.label}</bdi> · 远程服务（<bdi>{service.id}</bdi>）
          </p>
          <ul>
            {tools
              .filter((tool) => tool.binding === service.id)
              .map((tool) => (
                <li key={tool.id}>
                  工具　<bdi>{tool.name}</bdi>
                  {tool.name !== tool.id && (
                    <>
                      （清单标识 <bdi>{tool.id}</bdi>）
                    </>
                  )}
                </li>
              ))}
          </ul>
        </div>
      ))}
      <p>
        聊天中申请使用的工具　<bdi>{chatTools.join("、")}</bdi>
      </p>
    </>
  );
}

export function ReadDeclaration({
  declaration,
  title = "只读工具声明",
}: {
  declaration: PluginReadDeclaration;
  title?: string;
}) {
  return (
    <section>
      <h2>{title}</h2>
      <Services declaration={declaration} />
      <p className={styles.help}>
        这里只登记插件的申请，不会自动绑定服务、启用或调用工具。使用前需另行绑定并逐项许可。启用后，调用工具和把结果发给模型时无需再次确认。
      </p>
    </section>
  );
}

function ReadChanges({ preview }: { preview: PluginImportPreview }) {
  const before = preview.previous?.readDeclaration;
  const after = preview.readDeclaration;
  if (!preview.readSupport) return null;
  const unchanged = before && JSON.stringify(before) === JSON.stringify(after);
  return (
    <>
      {before ? (
        <section>
          <h2>
            {!after
              ? "移除只读工具声明"
              : unchanged
                ? "只读工具声明无变化"
                : "旧版只读工具声明"}
          </h2>
          {!unchanged && <Services declaration={before} />}
          <p>
            <strong>升级后，此插件旧版的服务绑定和工具许可全部失效。</strong>
            {after
              ? "即使工具同名，也需要重新绑定和许可。"
              : "新版不再申请这些工具。"}
            个人连接和其他插件不受影响。
          </p>
        </section>
      ) : preview.previous ? (
        <p>新版将新增只读工具声明。</p>
      ) : null}
      {after && (
        <ReadDeclaration
          declaration={after}
          title={preview.previous ? "新版只读工具声明" : undefined}
        />
      )}
    </>
  );
}

function Upgrade({
  preview,
  pinned,
}: {
  preview: PluginImportPreview;
  pinned: boolean;
}) {
  const { previous, manifest, losesPin } = preview;
  if (!previous || !preview.installable) return null;
  const next = pluginRevisionSummary(preview);
  const oldSdk = previous.sdk;
  const sdk = next.sdk;
  return (
    <section>
      <h2>升级影响</h2>
      <p>
        当前为「<bdi>{previous.name}</bdi>」{previous.packageVersion}
        ，所选版本为 {manifest.packageVersion}。同一 ID 无法证明来自同一发布者。
      </p>
      {previous.kind !== next.kind && (
        <p>
          类型　{kinds[previous.kind]} → {kinds[next.kind]}
        </p>
      )}
      <Changes
        label="可用入口"
        before={previous.openViews}
        after={next.openViews}
      />
      {previous.sidebarView !== next.sidebarView && (
        <p>
          侧栏入口　{previous.sidebarView ?? "无"} → {next.sidebarView ?? "无"}
        </p>
      )}
      <Changes
        label="受控页面"
        before={oldSdk?.views ?? []}
        after={sdk?.views ?? []}
      />
      <Changes
        label="聊天面板"
        before={oldSdk?.chatPanels ?? []}
        after={sdk?.chatPanels ?? []}
      />
      <Changes
        label="任务卡关联"
        before={oldSdk?.taskCards.map(cardLabel) ?? []}
        after={sdk?.taskCards.map(cardLabel) ?? []}
      />
      <Changes
        showUnchanged
        label="权限申请"
        before={previous.requestedPermissions.map(permissionLabel)}
        after={next.requestedPermissions.map(permissionLabel)}
      />
      <Changes
        label="不支持的功能"
        before={previous.unsupported.map(feature)}
        after={next.unsupported.map(feature)}
      />
      <p>
        升级成功后关闭旧视图，保持{previous.enabled ? "启用" : "停用"}状态。
        {losesPin ? (
          <strong>新版不提供侧栏入口，将取消固定。</strong>
        ) : pinned ? (
          "保留原固定位置。"
        ) : null}
        {(oldSdk || sdk) && "新版不会沿用旧版授权。"}
      </p>
      <details className={styles.help}>
        <summary>核对包摘要（SHA-256）</summary>
        <p>当前　{previous.packageDigest}</p>
        <p>所选　{preview.digest}</p>
      </details>
    </section>
  );
}

export function PackagePreview({
  preview,
  pinned,
  hostedTargets,
}: { preview: PluginImportPreview; pinned: boolean } & Support) {
  const {
    manifest,
    entries,
    sidebar,
    resources,
    totalBytes,
    sdk,
    panelEntries,
  } = preview;
  const chat = manifest.entrypoints?.chat;
  const available = new Set([
    ...entries.map((entry) => entry.view),
    ...(sdk?.chatPanels ?? []),
    ...(sdk?.taskCards.map((card) => card.view) ?? []),
  ]);
  const unavailable = manifest.views.filter((v) => !available.has(v.id));
  const inactiveChat = [
    ...(chat?.cards ?? []).filter(
      (id) => !sdk?.taskCards.some((c) => c.view === id),
    ),
    ...(chat?.panels ?? []).filter((id) => !sdk?.chatPanels.includes(id)),
    ...(preview.readDeclaration ? [] : (chat?.tools ?? [])),
  ];
  return (
    <>
      <section>
        <h2>
          <bdi>{manifest.name}</bdi>　{manifest.packageVersion}
        </h2>
        <p>{kinds[preview.kind]} · 本地目录 · <ManagementBadge tone="warning">来源未经认证</ManagementBadge></p>
        <p className={styles.help}>
          插件 ID　<bdi>{manifest.id}</bdi>
        </p>
        {manifest.minHostVersion && (
          <p>需要 Everon 插件宿主 {manifest.minHostVersion} 或更高版本。</p>
        )}
        {manifest.hostedOperations && !sdk && (
          <p>清单声明了平方计算，当前版本的宿主无法使用此任务。</p>
        )}
        {manifest.description && (
          <p>
            <bdi>{manifest.description}</bdi>
          </p>
        )}
      </section>
      <Upgrade preview={preview} pinned={pinned} />
      <ReadChanges preview={preview} />
      {!!entries.length && (
        <section>
          <h2>工作区入口</h2>
          {entries.map(({ view, path }) => (
            <p key={view}>
              <bdi>{view}</bdi> → <bdi>{path}</bdi>
              {sidebar?.view === view && " · 可固定到侧栏"}
            </p>
          ))}
          {preview.kind === "legacy" && (
            <p>旧版未声明侧栏入口，只能从扩展中心打开可用页面。</p>
          )}
        </section>
      )}
      {(!!unavailable.length || !!inactiveChat.length) && (
        <section>
          {!!unavailable.length && (
            <p>不可用视图　{unavailable.map((v) => v.id).join("、")}</p>
          )}
          {!!inactiveChat.length && (
            <p>聊天入口暂不可用 · {inactiveChat.join("、")}</p>
          )}
        </section>
      )}
      <Capabilities
        sdk={sdk}
        panelEntries={panelEntries}
        hostedTargets={hostedTargets}
        unsupported={preview.unsupported}
        requestedPermissions={manifest.permissions ?? []}
      />
      <section>
        <h2>
          {preview.blocked ? "所选文件" : "待同步文件"} · {resources.length} 项
          · {totalBytes} B
        </h2>
        <ul className={styles.files}>
          {resources.map(({ path, size }) => (
            <li key={path}>
              <bdi dir="ltr">{path}</bdi>
              <span>{size} B</span>
            </li>
          ))}
        </ul>
        <p className={styles.help}>
          {preview.blocked
            ? "仅供本机核对，不会上传。"
            : "仅列出选择器返回并通过校验的文件。确认时上传这份快照，不会重新读取目录。"}
        </p>
      </section>
    </>
  );
}
