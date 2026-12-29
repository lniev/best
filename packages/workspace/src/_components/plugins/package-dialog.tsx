import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  bindingPlan,
  pluginToolTarget,
  type BindingSnapshot,
  type PluginBindings,
} from "../../_hooks/use-workspace-plugin-bindings";
import { purposes } from "./plugin-category";
import { FolderOpen, X } from "lucide-react";
import {
  PLUGIN_PACKAGE_LIMITS as limits,
  type PluginReadOptions,
  type PluginCatalogSnapshot,
  type StaticPluginInstallation,
  type PluginCatalogSnapshotV2,
} from "@best/contracts";
import {
  pluginDirectoryNotice,
  type PluginImportPreview,
} from "../../_lib/plugin-import";
import shared from "../skills/skills.module.css";
import { Confirmation } from "./plugin-dialog";
import { installationRef } from "./plugin-form";
import type { PluginManagement } from "./plugin-management";
import {
  ReadDeclaration,
  Capabilities,
  kinds,
  PackagePreview,
} from "./package-preview";
import styles from "./plugins.module.css";

export type PackagePanel =
  | { mode: "import"; item?: StaticPluginInstallation }
  | { mode: "details"; item: StaticPluginInstallation }
  | { mode: "uninstall"; item: StaticPluginInstallation };

type Props = {
  panel: PackagePanel;
  management: PluginManagement;
  data: PluginCatalogSnapshot;
  mobile: boolean;
  close: (focus?: "tasks") => void;
  saved: (
    notice: string | { removingId: string },
    preview?: PluginImportPreview,
  ) => void;
  open: (item: StaticPluginInstallation, view: string) => void;
};

export function managementCatalog({ data, catalogV2 }: PluginManagement) {
  return data &&
    catalogV2 &&
    catalogV2.userId === data.userId &&
    catalogV2.catalogVersion === data.catalogVersion &&
    catalogV2.pinsVersion === data.pinsVersion
    ? catalogV2
    : null;
}

export function managedPackage(
  catalog: PluginCatalogSnapshotV2 | null,
  item: StaticPluginInstallation,
) {
  const row = catalog?.list.find(
    (entry) => entry.installationId === item.installationId,
  );
  return row &&
    "source" in row &&
    row.revisionId === item.revisionId &&
    row.version === item.version &&
    row.enabled === item.enabled &&
    row.removing === item.removing
    ? row
    : null;
}

const issueTitles = {
  busy: "升级请求已提交，暂未升级",
  conflict: "升级版本冲突",
  timeout: "上传超时，原回执未核实",
  unknown: "未能核实原操作回执",
  unverified: "已收到回执，安装结果待核实",
};

export function PackageDialog(props: Props) {
  const { panel, data, management, close, saved } = props;
  const { item } = panel;
  const stale =
    !!item &&
    !data.list.some(
      (row) =>
        "revisionId" in row &&
        row.installationId === item.installationId &&
        row.version === item.version &&
        row.revisionId === item.revisionId &&
        row.enabled === item.enabled &&
        row.removing === item.removing,
    );
  if (panel.mode === "uninstall") {
    const { item } = panel;
    const uses = purposes(
      item,
      managedPackage(managementCatalog(management), item)?.readDeclaration,
    );
    return (
      <Confirmation
        title={item.removing ? "重试清理？" : "卸载插件？"}
        action={item.removing ? "重试清理" : "确认卸载"}
        cancel={() => close()}
        busy={management.busy}
        error={stale ? "安装状态已变化，请关闭并核对最新目录。" : null}
        confirm={async () => {
          if (stale || management.busy) return;
          management.cancelPackage();
          if (await management.remove(installationRef(item)))
            saved({ removingId: item.installationId });
        }}
      >
        {uses.apps && uses.plugins && (
          <strong>卸载后，「插件」和「应用」中的两个入口都会移除。</strong>
        )}
        将关闭「<bdi>{item.name}</bdi>
        」的视图，移除本人所有设备上的入口、固定和已同步的插件包。不会删除本机目录、个人技能或独立连接。
        <bdi className={styles.url}>
          {item.pluginId} · {item.packageVersion}
        </bdi>
        {management.error && (
          <span role="alert" className={shared.error}>
            {management.error}
          </span>
        )}
      </Confirmation>
    );
  }
  return <PackageDrawer {...props} stale={stale} />;
}

type Stage =
  | { phase: "choose"; error?: string; failed?: boolean; expired?: true }
  | { phase: "reading"; catalog: PluginCatalogSnapshotV2 }
  | { phase: "sending"; upgrade: boolean }
  | {
      phase: "preview";
      catalog: PluginCatalogSnapshotV2;
      preview: PluginImportPreview;
    };

export function packageSubmission(
  stage:
    | { phase: "choose" | "reading" | "preview" }
    | Extract<Stage, { phase: "sending" }>,
  management: Pick<PluginManagement, "waitingForLocalTasks">,
) {
  if (stage.phase !== "sending") return null;
  if (stage.upgrade && management.waitingForLocalTasks === true) {
    return {
      waiting: true,
      heading: "等待本机任务结束",
      message:
        "升级文件尚未发送。请在「插件任务」中处理未结束的任务。停止等待只会取消本次升级，不会停止原任务。处理后请重新选择插件包并确认升级。",
      action: "停止升级等待，返回处理任务",
    };
  }
  return {
    waiting: false,
    heading: "正在提交插件包",
    message:
      "正在核验并提交这份快照。若未收到提交结果，Best 只查询原操作回执，不会自动重新提交。停止等待无法撤回已送达的内容，请刷新目录核对结果。",
    action: "停止等待",
  };
}

function PackageDrawer({
  panel,
  data,
  management,
  close,
  saved,
  open,
  mobile,
  stale,
}: Props & { stale: boolean }) {
  const { item } = panel;
  const { busy, cancelPackage, packageSupported, hostedTargets } = management;
  const [stage, setStage] = useState<Stage>({ phase: "choose" });
  const [consent, setConsent] = useState(false);
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const pending = useRef<symbol | null>(null);
  const preview = stage.phase === "preview" ? stage.preview : null;
  const submission = packageSubmission(stage, management);
  const details = panel.mode === "details";
  const catalog = managementCatalog(management);
  const managed = item && !stale ? managedPackage(catalog, item) : null;
  const usage = item ? purposes(item, managed?.readDeclaration) : undefined;
  const dual = usage?.apps && usage.plugins;
  const failure =
    stage.phase === "choose" && stage.failed ? management.error : null;
  const expired = "catalog" in stage && stage.catalog !== catalog;
  const outdated =
    expired ||
    stale ||
    (preview &&
      (preview.userId !== data.userId ||
        preview.catalogVersion !== data.catalogVersion));
  const blocked = outdated
    ? "目录或安装已变化，请关闭后重新选择。"
    : preview?.blocked;
  const canConsent =
    !!catalog &&
    packageSupported &&
    !blocked &&
    !!preview?.installable &&
    !busy;
  const canSubmit = canConsent && consent;
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      pending.current = null;
      if (!details) cancelPackage();
      element.close();
    };
  }, [cancelPackage, details]);

  useLayoutEffect(() => {
    title.current?.focus();
    dialog.current?.querySelector("article")?.scrollTo(0, 0);
  }, [stage.phase]);

  useLayoutEffect(() => {
    if (stage.phase !== "choose" || !stage.expired) return;
    pending.current = null;
    cancelPackage();
  }, [cancelPackage, stage]);

  // Recovery may return the same version, but never the same consent.
  if (expired) {
    setConsent(false);
    setStage({
      phase: "choose",
      expired: true,
      error: "预览已失效，请核对最新目录后重新选择插件包。",
    });
  }

  function dismiss() {
    if (submission?.waiting) {
      // Abort before closing. The last task could finish before unmount.
      pending.current = null;
      cancelPackage();
      close("tasks");
    } else close();
  }

  function reset() {
    pending.current = null;
    cancelPackage();
    setConsent(false);
    setStage({ phase: "choose" });
  }

  async function choose() {
    if (pending.current || busy || stale || !catalog) return;
    const token = Symbol();
    pending.current = token;
    setStage({ phase: "reading", catalog });
    try {
      // Keep the native directory picker in the original click stack.
      const result = await management.previewPackage(item?.installationId);
      if (pending.current !== token) return;
      setStage(
        result
          ? { phase: "preview", catalog, preview: result }
          : { phase: "choose" },
      );
    } catch (error) {
      if (pending.current === token)
        setStage({
          phase: "choose",
          error:
            error instanceof Error
              ? error.message
              : "无法读取目录，请重新选择。",
        });
    } finally {
      if (pending.current === token) pending.current = null;
    }
  }

  async function confirm() {
    if (pending.current || !canSubmit || !preview) return;
    const token = Symbol();
    pending.current = token;
    setConsent(false);
    const upgrade = !!preview.previous;
    setStage({ phase: "sending", upgrade });
    const ok = await (
      upgrade
        ? management.upgradePackage(preview, preview.readSupport)
        : management.installPackage(
            preview,
            preview.readSupport === "remote-read-v1"
              ? preview.readSupport
              : undefined,
          )
    ).catch(() => false);
    if (pending.current !== token) return;
    if (ok) {
      saved(
        upgrade
          ? "已升级，请重新打开可用入口。"
          : "已安装，请在「更多操作」中启用。",
        preview,
      );
    } else {
      pending.current = null;
      setStage({
        phase: "choose",
        failed: true,
      });
    }
  }

  return (
    <dialog
      ref={dialog}
      className={shared.drawer}
      data-mobile={mobile}
      aria-labelledby={heading}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header className={shared.header}>
        <h1 tabIndex={-1} ref={title} id={heading}>
          {details
            ? "插件详情"
            : submission
              ? submission.heading
              : preview
                ? preview.previous
                  ? "升级预览"
                  : "安装预览"
                : item
                  ? "升级插件"
                  : "导入插件包"}
        </h1>
        <button
          className={shared.icon}
          aria-label={
            submission?.waiting
              ? "停止升级等待并关闭"
              : (submission?.action ?? "关闭")
          }
          onClick={dismiss}
        >
          <X aria-hidden />
        </button>
      </header>
      <article className={shared.scroll}>
        <div className={shared.editor + " " + styles.package}>
          {!packageSupported && (
            <p role="status">
              当前环境不支持运行插件包，仅可预览，不能安装、升级或打开。
            </p>
          )}
          {!submission && blocked && (
            <p role="alert" className={shared.error}>
              {blocked}
            </p>
          )}
          {(failure || (!submission && !catalog)) && (
            <div role="alert" className={shared.error}>
              {failure && management.packageIssue && (
                <h2>{issueTitles[management.packageIssue]}</h2>
              )}
              {failure ||
                "暂时无法核对工具声明，请刷新应用目录后再导入或升级。"}{" "}
              <button
                className={styles.retry}
                disabled={busy || management.loading}
                onClick={() => void management.refresh()}
              >
                刷新目录
              </button>
            </div>
          )}
          {stage.phase === "choose" && stage.error && (
            <p role="alert" className={shared.error}>
              {stage.error}
            </p>
          )}
          {details && item ? (
            <>
              <section>
                <h2>
                  <bdi>{item.name}</bdi>　{item.packageVersion}
                </h2>
                <p>{kinds[item.kind]} · 本地目录 · 来源未经认证</p>
                {dual && (
                  <p className={styles.help}>
                    此扩展同时显示在「插件」和「应用」里，启用状态、授权和卸载操作共用。
                  </p>
                )}
                <p className={styles.help}>
                  插件 ID　<bdi>{item.pluginId}</bdi>
                </p>
                {!item.enabled && <p>已停用，请在「更多操作」中启用。</p>}
                {item.kind === "legacy" && (
                  <p>旧版未声明侧栏入口，不能固定。</p>
                )}
              </section>
              {item.kind !== "chat" && item.openViews.length > 0 && (
                <section>
                  <h2>工作区入口</h2>
                  <div className={styles.views}>
                    {item.openViews.map((view) => (
                      <button
                        key={view}
                        disabled={
                          busy || stale || !item.enabled || !packageSupported
                        }
                        onClick={() => open(item, view)}
                      >
                        打开 {view}
                      </button>
                    ))}
                  </div>
                </section>
              )}
              {managed?.readDeclaration && (
                <>
                  <ReadDeclaration declaration={managed.readDeclaration} />
                  {managed.enabled &&
                    !managed.removing &&
                    management.readTools &&
                    !busy && (
                      <ToolBindings
                        key={managed.revisionId}
                        item={managed}
                        bindings={management.readTools}
                      />
                    )}
                </>
              )}
              <Capabilities
                sdk={item.sdk}
                hostedTargets={packageSupported ? hostedTargets : undefined}
                requestedPermissions={item.requestedPermissions}
                unsupported={
                  managed?.unsupported ??
                  item.unsupported.filter(
                    (key) => key !== "tools" && key !== "mcp" && key !== "chat",
                  )
                }
              />
            </>
          ) : submission ? (
            <p role="status">{submission.message}</p>
          ) : preview ? (
            <PackagePreview
              preview={preview}
              hostedTargets={packageSupported ? hostedTargets : undefined}
              pinned={
                !!preview.previous &&
                data.pinnedIds.includes(preview.previous.installationId)
              }
            />
          ) : (
            <>
              {item && !stale && (
                <p>
                  当前为「<bdi>{item.name}</bdi>」{item.packageVersion}，请选择
                  ID 为 <bdi>{item.pluginId}</bdi> 的更高版本。
                </p>
              )}
              <section>
                <h2>选择插件根目录</h2>
                <p>{pluginDirectoryNotice}</p>
                <p>
                  选择目录只在本机检查文件，不运行插件。每次上传前都需要你重新确认。
                </p>
              </section>
              <section>
                <h2>支持的内容</h2>
                <p>
                  支持基础 HTML、包内样式、脚本和 PNG
                  图片。插件可声明工作区入口、聊天面板和任务卡。任务需要本机配置和单独授权。可登记远程只读工具声明，随包技能不上传、不加载。
                </p>
                <p>
                  桌面插件可按项目申请浏览器、终端、开发服务和文件权限。目录包按账号、插件版本和项目首次授权，之后写文件及运行其它命令可直接执行，终端可联网并访问项目外文件，可在项目设置撤销。
                </p>
                <p className={styles.help}>
                  最多 {limits.files} 个文件，合计 {limits.totalBytes / 1048576}{" "}
                  MiB。单个文件最多 {limits.fileBytes / 1024} KiB，plugin.json
                  最多 {limits.manifestBytes / 1024} KiB。
                </p>
              </section>
              <p className={styles.help}>
                安装和升级需要配置插件私有存储。存储不可用时仍可预览或添加网址。
              </p>
              {stage.phase === "reading" && (
                <p role="status">正在选择并检查目录…</p>
              )}
              {stage.phase === "choose" &&
                stage.failed &&
                !management.error && (
                  <p role="status">
                    请核对最新目录。如需再次提交，请重新选择插件包。
                  </p>
                )}
            </>
          )}
          {preview && !preview.blocked && (
            <label className={styles.consent}>
              <input
                type="checkbox"
                checked={consent && canConsent}
                disabled={!canConsent}
                onChange={(event) => setConsent(event.target.checked)}
              />
              <span>
                我同意将以上 {preview.resources.length}{" "}
                个文件上传至我的私有存储，并同步到本人账号的其他设备。
                {preview.readSupport === "remote-read-v1"
                  ? "我同意登记上述只读工具声明。"
                  : preview.readSupport === "none-v1"
                    ? "我同意移除旧版的只读工具声明。"
                    : null}
                {preview.readSupport &&
                  preview.previous?.readDeclaration &&
                  "我了解旧版的服务绑定和工具许可将失效。"}
                运行结果不会上传。本次确认不授予操作权限。
                {!preview.previous && "安装后默认停用。"}
              </span>
            </label>
          )}
          <footer className={shared.footer}>
            <button
              onClick={dismiss}
              className={submission?.waiting ? shared.primary : undefined}
            >
              {submission?.action ?? (details ? "关闭" : "取消")}
            </button>
            {preview ? (
              <>
                <button disabled={busy} onClick={reset}>
                  重新选择
                </button>
                <button
                  className={shared.primary}
                  disabled={!canSubmit}
                  onClick={confirm}
                >
                  {preview.previous ? "确认上传并升级" : "确认上传并安装"}
                </button>
              </>
            ) : (
              !details &&
              !submission && (
                <button
                  className={shared.primary}
                  disabled={
                    !catalog || busy || stale || stage.phase === "reading"
                  }
                  onClick={choose}
                >
                  <FolderOpen size={16} aria-hidden />
                  选择目录
                </button>
              )
            )}
          </footer>
        </div>
      </article>
    </dialog>
  );
}

type Selection = { ref: string; toolId: string | null };

function ToolOrigin({
  options,
  toolId,
}: {
  options: PluginReadOptions;
  toolId: string;
}) {
  const source = pluginToolTarget(options, toolId);
  const sameOrigin =
    options.candidates.filter(
      (c) =>
        c.origin === source.origin && c.connection.label === source.service,
    ).length > 1;
  return (
    <div className={styles.toolOrigin}>
      <bdi>{source.service}</bdi>
      <span>{source.hasCredential ? "已配置凭据" : "无凭据"}</span>
      <bdi className={styles.url}>{source.origin}</bdi>
      {sameOrigin && <span>连接 ID　{source.connectionId}</span>}
    </div>
  );
}

function ToolBindings({
  bindings,
  item,
}: {
  bindings: PluginBindings;
  item: StaticPluginInstallation;
}) {
  const [view, setView] = useState<BindingSnapshot>();
  const [choice, setChoice] = useState<Selection>();
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const owner = useRef<AbortController | null>(null);
  const running = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const restore = useRef<string | null>(null);
  const options = view?.options;
  const plan =
    choice && options && bindingPlan(options, choice.ref, choice.toolId);
  const action = !plan?.pick ? "解绑" : plan.affected.length ? "换绑" : "绑定";
  const focus = useRef(false);
  useLayoutEffect(
    () => () => {
      owner.current?.abort();
    },
    [],
  );
  useLayoutEffect(() => {
    if (!focus.current) return;
    focus.current = false;
    const button =
      restore.current &&
      heading.current?.parentElement?.querySelector<HTMLButtonElement>(
        '[data-choice="' + restore.current + '"]',
      );
    restore.current = null;
    if (button) button.focus();
    else {
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: "start" });
    }
  }, [view, choice, message, pending]);

  async function load(change?: Selection) {
    if (running.current) return;
    running.current = true;
    const request = change ? owner.current : new AbortController();
    if (!request || request.signal.aborted) {
      running.current = false;
      return;
    }
    if (!change) owner.current?.abort();
    owner.current = request;
    setPending(true);
    setView(undefined);
    setChoice(undefined);
    setMessage(change ? "正在提交并核对当前绑定…" : "正在查询我的连接…");
    focus.current = true;
    try {
      const result =
        change && view
          ? await view.save(change.ref, change.toolId)
          : {
              view: await bindings.open(
                {
                  installationId: item.installationId,
                  expectedVersion: item.version,
                  expectedRevisionId: item.revisionId,
                },
                request.signal,
              ),
              notice: "",
            };
      if (!result.view.current()) throw new Error();
      result.view.signal.addEventListener(
        "abort",
        () => {
          if (request.signal.aborted || running.current) return;
          focus.current = !!heading.current?.parentElement?.contains(
            document.activeElement,
          );
          setChoice(undefined);
          setView(undefined);
          setMessage("绑定信息已失效，请重新查询。");
        },
        { once: true },
      );
      setView(result.view);
      setMessage(result.notice);
    } catch {
      if (!request.signal.aborted)
        setMessage(
          change
            ? "暂时无法确认更改结果，请重新查询绑定。"
            : "无法核对当前绑定。请确认插件与个人工具仍已启用。",
        );
    } finally {
      running.current = false;
      if (!request.signal.aborted) {
        const active = document.activeElement;
        focus.current =
          active === heading.current ||
          active === document.body ||
          active === heading.current?.closest("dialog");
        setPending(false);
      }
    }
  }
  function choose(next?: Selection) {
    if (running.current) return;
    if (choice && !next)
      restore.current = choice.ref + ":" + (choice.toolId ?? "");
    focus.current = true;
    setChoice(next);
    setMessage("");
  }
  return (
    <section className={styles.bindings}>
      <h2 tabIndex={-1} ref={heading}>
        {choice ? "确认" + action : "我的工具绑定"}
      </h2>
      {message && <p role="status">{message}</p>}
      {options && choice && plan ? (
        <>
          <p>
            工具　<bdi>{choice.ref}</bdi>
          </p>
          {plan.affected.length > 0 && (
            <div className={styles.service}>
              <p>将解除以下绑定</p>
              <ToolOrigin options={options} toolId={plan.affected[0].toolId} />
              <ul>
                {plan.affected.map((link) => {
                  const name = pluginToolTarget(options, link.toolId).name;
                  return (
                    <li key={link.linkId}>
                      <bdi>{link.ref}</bdi>
                      {name !== link.ref && (
                        <>
                          {" "}
                          · <bdi>{name}</bdi>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {choice.toolId && (
            <div className={styles.service}>
              <p>
                将绑定工具{" "}
                <bdi>{pluginToolTarget(options, choice.toolId).name}</bdi>
              </p>
              <ToolOrigin options={options} toolId={choice.toolId} />
            </div>
          )}
          {plan.affected.length > 1 && (
            <p>
              <strong>
                同一服务只能使用一个连接。其余工具将解除绑定，需要单独重新选择。
              </strong>
            </p>
          )}
          <p className={styles.help}>
            只更改此插件的绑定。个人连接和工具开关保持不变，不会发起调用或把结果发给模型。
          </p>
          <div className={shared.footer}>
            <button onClick={() => choose()}>取消</button>
            <button
              className={shared.primary}
              onClick={(e) => {
                if (e.detail < 2) void load(choice);
              }}
            >
              确认{action}
            </button>
          </div>
        </>
      ) : (
        !pending && (
          <>
            {!options && (
              <p className={styles.help}>
                查看个人连接中已启用、与声明匹配的只读工具。
              </p>
            )}
            {options && !options.candidates.length && (
              <p>
                没有可绑定的工具。请在个人连接中启用对应的远程只读工具，再刷新。
              </p>
            )}
            {options &&
              options.candidates.length > 0 &&
              options.declaration.tools.map((tool) => {
                const link = options.links.find((l) => l.ref === tool.id);
                const available = options.candidates.flatMap((c) =>
                  c.tools.list.filter(
                    (t) => t.name === tool.name && t.id !== link?.toolId,
                  ),
                );
                return (
                  <div key={tool.id} className={styles.bindingGroup}>
                    <h3>
                      <bdi>{tool.id}</bdi>
                      {tool.id !== tool.name && (
                        <>
                          {" "}
                          · <bdi>{tool.name}</bdi>
                        </>
                      )}
                      {"　"}
                      {link ? "已绑定" : "未绑定"}
                    </h3>
                    {link && (
                      <div className={styles.toolRow}>
                        <ToolOrigin options={options} toolId={link.toolId} />
                        <button
                          aria-label={
                            "解绑 " +
                            tool.id +
                            " · " +
                            pluginToolTarget(options, link.toolId).origin
                          }
                          data-choice={tool.id + ":"}
                          onClick={() => choose({ ref: tool.id, toolId: null })}
                        >
                          解绑
                        </button>
                      </div>
                    )}
                    {!available.length && !link && (
                      <p className={styles.help}>没有可用的匹配工具。</p>
                    )}
                    {available.map((target) => {
                      const allowed = !!bindingPlan(
                        options,
                        tool.id,
                        target.id,
                      );
                      return (
                        <div key={target.id} className={styles.toolRow}>
                          <ToolOrigin options={options} toolId={target.id} />
                          {allowed ? (
                            <button
                              aria-label={
                                (link ? "换绑 " : "绑定 ") +
                                tool.id +
                                " · " +
                                pluginToolTarget(options, target.id).origin
                              }
                              data-choice={tool.id + ":" + target.id}
                              onClick={() =>
                                choose({ ref: tool.id, toolId: target.id })
                              }
                            >
                              {link ? "换绑" : "绑定"}
                            </button>
                          ) : (
                            <span className={styles.help}>
                              请先在同一服务的已绑定工具上换绑。
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            <div className={styles.views}>
              <button onClick={() => void load()}>
                {options ? "刷新绑定" : "查看可绑定工具"}
              </button>
            </div>
          </>
        )
      )}
    </section>
  );
}
