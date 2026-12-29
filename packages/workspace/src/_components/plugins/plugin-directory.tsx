"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  Ellipsis,
  Upload,
  Info,
  ArrowUpCircle,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  SearchX,
  Trash2,
} from "lucide-react";
import type { PluginCatalogItem, PluginCatalogSnapshot } from "@best/contracts";
import {
  purposes,
  splitDirectory,
  destination,
  type SectionKey,
} from "./plugin-category";
import { pluginRevisionSummary } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { DirectoryAdd } from "../skills/catalog";
import type { DirectorySection } from "../skills/skill-directory";
import type { SkillDirectoryProps } from "../skills/skill-directory";
import directory from "../skills/skill-directory.module.css";
import {
  managedPackage,
  managementCatalog,
  PackageDialog,
  type PackagePanel,
} from "./package-dialog";
import { PluginDialog, type PluginPanel } from "./plugin-dialog";
import { filterPlugins, installationRef } from "./plugin-form";
import { kinds } from "./package-preview";
import { PluginIcon } from "./plugin-icon";
import type { PluginManagement } from "./plugin-management";
import styles from "./plugins.module.css";

type ReportValue = string | { removingId: string };

interface Report {
  section: SectionKey;
  value: ReportValue;
}

type Entry = { item: PluginCatalogItem; pinned: boolean; pinsVersion: number };
type Panel = PluginPanel | PackagePanel;
type Show = (panel: Panel, button: HTMLButtonElement) => void;

function Entries({
  section,
  items,
  data,
  management,
  show,
  notify,
}: {
  section: SectionKey;
  items: PluginCatalogItem[];
  data: PluginCatalogSnapshot;
  management: PluginManagement;
  show: Show;
  notify: (message: string) => void;
}) {
  const [menu] = useState(() => Menu.createHandle<Entry>());
  const portal = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const isApp = section === "apps";
  const noun = isApp ? "应用" : "插件";
  const { busy } = management;
  const catalog = managementCatalog(management);

  function present(panel: Panel) {
    if (trigger.current?.isConnected) show(panel, trigger.current);
  }
  async function toggle(item: PluginCatalogItem) {
    notify("");
    if (!(await management.setEnabled(installationRef(item), !item.enabled)))
      return;
    if (item.enabled) {
      notify(
        data.pinnedIds.includes(item.installationId)
          ? "已停用，Best 内视图已关闭。原有固定入口会在重新启用后恢复。"
          : "已停用，Best 内视图已关闭。",
      );
    } else if ("source" in item && !management.packageSupported) {
      notify("已启用，请在支持插件包的设备上使用。");
    } else if ("source" in item && item.sdk) {
      notify(
        item.kind === "chat"
          ? "已启用。请在聊天中主动选择此插件，启用不会授予权限。"
          : "已启用。使用插件申请的操作仍需单独授权。",
      );
    } else {
      notify("已启用，可点击应用打开。");
    }
  }
  async function pin({ item, pinned, pinsVersion }: Entry) {
    notify("");
    if (await management.setPinned(installationRef(item), !pinned, pinsVersion))
      notify(
        pinned
          ? "已取消固定。当前视图不受影响，启用时仍可从这里打开。"
          : "已固定到左侧栏，顺序会随账号同步。",
      );
  }
  return (
    <>
      <ul
        className={directory.grid}
        data-plugin-section={section}
        aria-label={isApp ? "我的应用" : "我的插件"}
      >
        {items.map((item) => {
          const pinned = data.pinnedIds.includes(item.installationId);
          const pack = "source" in item ? item : null;
          const uses = purposes(
            item,
            pack ? managedPackage(catalog, pack)?.readDeclaration : undefined,
          );
          const description =
            "binding" in item
              ? item.binding.url
              : managedPackage(catalog, item)?.readDeclaration
                ? `${kinds[item.kind]} · 含只读工具声明 · ${item.packageVersion}`
                : item.sdk
                  ? `${kinds[item.kind]} · ${item.kind === "chat" ? "从聊天使用" : item.kind === "hybrid" ? "工作区与聊天" : "工作区"} · ${item.packageVersion}`
                  : `静态包 · ${item.packageVersion} · ${item.pluginId}`;
          const mainViews =
            pack &&
            pack.kind !== "chat" &&
            !pack.removing &&
            management.packageSupported
              ? pack.openViews
              : [];
          const direct =
            item.enabled && isApp && (!pack || mainViews.length === 1);
          const action = direct
            ? "打开"
            : !pack
              ? "编辑"
              : pack.removing
                ? "重试清理"
                : item.enabled && mainViews.length > 1
                  ? "选择入口"
                  : "查看";
          const label = `${action}${noun}：${item.name} · ${description}`;
          return (
            <li key={item.installationId} className={directory.row}>
              <button
                type="button"
                className={directory.entry}
                title={label}
                aria-label={label}
                aria-haspopup={direct ? undefined : "dialog"}
                disabled={busy}
                onClick={({ currentTarget }) => {
                  const ref = installationRef(item);
                  if ("binding" in item) {
                    if (direct) management.open(ref, currentTarget);
                    else show({ mode: "edit", item }, currentTarget);
                  } else if (direct)
                    management.open(ref, currentTarget, mainViews[0]);
                  else
                    show(
                      { mode: item.removing ? "uninstall" : "details", item },
                      currentTarget,
                    );
                }}
              >
                <span
                  className={directory.icon}
                  data-tone={item.enabled ? "sky" : "violet"}
                >
                  <PluginIcon icon={item.icon} />
                </span>
                <span className={directory.detail}>
                  <span className={directory.name}>
                    <bdi>{item.name}</bdi>
                    {uses.apps && uses.plugins && (
                      <small title="在插件和应用中共用一份安装与授权">
                        双用途
                      </small>
                    )}
                    {pack?.removing ? (
                      <small>清理中</small>
                    ) : !item.enabled ? (
                      <small>已停用</small>
                    ) : pinned ? (
                      <small>已固定</small>
                    ) : null}
                  </span>
                  <bdi className={directory.description} dir="ltr">
                    {description}
                  </bdi>
                </span>
              </button>
              <Menu.Trigger
                className={directory.manage}
                handle={menu}
                disabled={busy}
                payload={{ item, pinned, pinsVersion: data.pinsVersion }}
                aria-label={`管理${noun}：${item.name} · ${description}`}
                title="更多操作"
              >
                <Ellipsis size={21} aria-hidden />
              </Menu.Trigger>
            </li>
          );
        })}
      </ul>
      <div ref={portal} />
      <Menu.Root
        handle={menu}
        onOpenChange={(open, details) => {
          if (open && details.trigger instanceof HTMLButtonElement)
            trigger.current = details.trigger;
        }}
      >
        {({ payload }) => {
          if (!payload) return null;
          const { item, pinned } = payload;
          const pack = "source" in item ? item : null;
          const stale = !data.list.some(
            (row) =>
              row.installationId === item.installationId &&
              row.version === item.version,
          );
          const disabled = busy || stale;
          return (
            <Menu.Portal container={portal}>
              <Menu.Positioner
                className={directory.positioner}
                positionMethod="fixed"
                align="end"
                sideOffset={5}
                collisionPadding={8}
              >
                <Menu.Popup
                  className={directory.menu}
                  aria-label={`${noun}操作`}
                >
                  {!pack?.removing && (
                    <>
                      {"binding" in item ? (
                        <Menu.Item
                          disabled={disabled}
                          onClick={() => present({ mode: "edit", item })}
                        >
                          <Pencil size={16} aria-hidden />
                          编辑应用
                        </Menu.Item>
                      ) : (
                        <>
                          <Menu.Item
                            disabled={disabled}
                            onClick={() => present({ mode: "details", item })}
                          >
                            <Info size={16} aria-hidden />
                            {isApp ? "应用详情" : "插件详情"}
                          </Menu.Item>
                          <Menu.Item
                            disabled={
                              disabled || !managedPackage(catalog, item)
                            }
                            onClick={() => present({ mode: "import", item })}
                          >
                            <ArrowUpCircle size={16} aria-hidden />
                            {isApp ? "升级应用" : "升级插件"}
                          </Menu.Item>
                        </>
                      )}
                      <Menu.Item
                        disabled={disabled}
                        onClick={() => void toggle(item)}
                      >
                        <Power size={16} aria-hidden />
                        {item.enabled ? "停用" : "启用"}
                        {noun}
                      </Menu.Item>
                      {(!pack || (pack.kind !== "chat" && pack.sidebarView)) &&
                        (item.enabled || pinned) && (
                          <Menu.Item
                            disabled={disabled}
                            onClick={() => void pin(payload)}
                          >
                            {pinned ? (
                              <PinOff size={16} aria-hidden />
                            ) : (
                              <Pin size={16} aria-hidden />
                            )}
                            {pinned ? "取消固定" : "固定到左侧栏"}
                          </Menu.Item>
                        )}
                    </>
                  )}
                  <Menu.Item
                    disabled={disabled}
                    className={directory.danger}
                    onClick={() =>
                      present(
                        "binding" in item
                          ? { mode: "remove", item }
                          : { mode: "uninstall", item },
                      )
                    }
                  >
                    <Trash2 size={16} aria-hidden />
                    {!pack
                      ? "移除应用"
                      : pack.removing
                        ? "重试清理"
                        : "卸载插件"}
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          );
        }}
      </Menu.Root>
    </>
  );
}

export function usePluginDirectory(
  userId: string,
  mobile: boolean,
  main: RefObject<HTMLElement | null>,
  management?: PluginManagement,
): SkillDirectoryProps["plugins"] {
  const { auth } = useWorkspaceApi();
  const [filters, setFilters] = useState({ plugins: "", apps: "" });
  const pluginAdd = useRef<HTMLButtonElement>(null);
  const appAdd = useRef<HTMLButtonElement>(null);
  const [arrival, setArrival] = useState<{ section: SectionKey }>();
  const [report, setReport] = useState<Report>();
  const [panel, setPanel] = useState<Panel>();
  const trigger = useRef<HTMLButtonElement>(null);
  const focusTasks = useRef(false);
  const busy = management?.busy;
  const data = management?.data;
  const mismatch = !!data && String(data.userId) !== userId;
  useLayoutEffect(
    () =>
      auth.subscribe(() => {
        setPanel(undefined);
        setFilters({ plugins: "", apps: "" });
        setArrival(undefined);
        setReport(undefined);
        focusTasks.current = false;
        trigger.current = null;
      }),
    [auth],
  );
  useLayoutEffect(() => {
    if (panel || busy || !trigger.current) return;
    if (focusTasks.current) {
      // Restore before paint so the next keystroke can open the task list.
      focusTasks.current = false;
      const tasks = main.current
        ?.closest(':has(> nav[aria-label="工作区"])')
        ?.querySelector<HTMLButtonElement>(
          ':scope > nav[aria-label="工作区"] > button[aria-expanded][aria-label^="插件任务"]',
        );
      tasks?.focus({ preventScroll: true });
      if (tasks && tasks.ownerDocument.activeElement === tasks) {
        trigger.current = null;
        return;
      }
    }
    const frame = requestAnimationFrame(() => {
      const button = trigger.current;
      trigger.current = null;
      (button?.isConnected && !button.disabled ? button : main.current)?.focus({
        preventScroll: true,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [busy, main, panel]);
  if (panel && (!data || mismatch)) setPanel(undefined);
  if (!management || mismatch) return undefined;
  const { error, loading, refresh } = management;

  function show(next: Panel, button: HTMLButtonElement) {
    if (busy) return;
    trigger.current = button;
    focusTasks.current = false;
    setReport(undefined);
    setPanel(next);
  }
  function retry() {
    setReport(undefined);
    void refresh();
  }
  const catalog = managementCatalog(management);
  const grouped =
    data &&
    splitDirectory(data.list, (item) =>
      "source" in item
        ? managedPackage(catalog, item)?.readDeclaration
        : undefined,
    );
  const section = (key: SectionKey): DirectorySection => {
    const notice =
      report !== undefined && report.section === key ? report.value : undefined;
    const notify = (value: ReportValue) => {
      if (value === "") {
        setReport(undefined);
        return;
      }
      setReport({ section: key, value });
    };
    const isApp = key === "apps";
    const label = isApp ? "应用" : "插件";
    const rows = grouped?.[key];
    const addReady = !!data && !busy && (isApp || !!catalog);
    const search = filters[key];
    const items = rows && filterPlugins(rows, search);
    const setSearch = (value: string) =>
      setFilters((current) => ({ ...current, [key]: value }));
    const triggerRef = isApp ? appAdd : pluginAdd;
    return {
      count: rows?.length,
      entries: rows?.map((item) => ({
        id: item.installationId,
        name: item.name,
        detail: "binding" in item ? item.binding.url : item.pluginId,
      })),
      search,
      onSearch(value) {
        setSearch(value);
        notify("");
      },
      actions: (
        <DirectoryAdd
          disabled={!addReady}
          triggerRef={triggerRef}
          label={isApp ? "添加应用" : "导入插件包"}
        >
          {isApp && (
            <Menu.Item
              onClick={() => {
                if (triggerRef.current)
                  show({ mode: "create" }, triggerRef.current);
              }}
            >
              <Plus size={16} aria-hidden />
              添加 HTTPS 应用
            </Menu.Item>
          )}
          <Menu.Item
            disabled={!catalog}
            onClick={() => {
              if (triggerRef.current)
                show({ mode: "import" }, triggerRef.current);
            }}
          >
            <Upload size={16} aria-hidden />
            导入目录包
          </Menu.Item>
        </DirectoryAdd>
      ),
      content: (
        <>
          <h2>
            我的{label}
            {items && search.trim() ? <span>{items.length} 项匹配</span> : null}
            <button
              className={styles.refresh}
              type="button"
              disabled={busy || loading}
              onClick={retry}
              aria-label={`刷新${label}`}
              title={`刷新${label}`}
            >
              <RefreshCw size={16} aria-hidden />
            </button>
          </h2>
          {!isApp && data && !managementCatalog(management) && !error && (
            <p role="status" className={styles.notice}>
              {loading
                ? "正在核对插件声明…"
                : "暂时无法核对插件声明，请刷新应用目录后再导入或升级。"}
            </p>
          )}
          {!isApp && !management.packageSupported && (
            <p className={styles.notice} role="status">
              当前环境仅支持预览插件包，不能安装、升级或打开。HTTPS
              应用不受影响。
            </p>
          )}
          {(!panel || !data) && error && (
            <div className={directory.status} role="alert">
              <p className={directory.danger}>{error}</p>
              <button disabled={busy || loading} onClick={retry}>
                {management.packageIssue ? "刷新目录" : "重试"}
              </button>
            </div>
          )}
          {!error && notice && (
            <p className={styles.notice} role="status">
              {typeof notice === "string"
                ? notice
                : !data
                  ? "已受理清理请求，请刷新目录核对结果。"
                  : data.list.some(
                        (row) => row.installationId === notice.removingId,
                      )
                    ? "已受理清理请求。若仍显示「清理中」，可刷新查看或重试清理。"
                    : "已卸载插件，本机目录不受影响。"}
            </p>
          )}
          {data && items ? (
            items.length ? (
              <Entries
                section={key}
                items={items}
                data={data}
                management={management}
                show={show}
                notify={notify}
              />
            ) : (
              !error && (
                <div className={directory.empty} role="status">
                  {search.trim() ? (
                    <>
                      <SearchX size={32} aria-hidden />
                      <strong>未找到匹配的{label}</strong>
                      <button type="button" onClick={() => setSearch("")}>
                        清空搜索条件
                      </button>
                    </>
                  ) : (
                    <>
                      <Puzzle size={32} aria-hidden />
                      <strong>还没有{label}</strong>
                      <p>
                        {isApp
                          ? "添加 HTTPS 网址，或导入能独立打开的应用包。"
                          : "导入带有聊天面板或 Agent 工具的插件包。"}
                      </p>
                    </>
                  )}
                </div>
              )
            )
          ) : (
            !error && (
              <div className={directory.empty} role="status">
                正在加载{label}…
              </div>
            )
          )}
          {panel &&
            data &&
            (panel.mode === "import" ||
            panel.mode === "uninstall" ||
            panel.mode === "details" ? (
              <PackageDialog
                panel={panel}
                data={data}
                mobile={mobile}
                management={management}
                close={(focus) => {
                  focusTasks.current = focus === "tasks";
                  setPanel(undefined);
                }}
                saved={(message, preview) => {
                  const next = preview
                    ? destination(pluginRevisionSummary(preview), key)
                    : key;
                  setPanel(undefined);
                  setFilters((prev) => ({ ...prev, [next]: "" }));
                  setReport({ section: next, value: message });
                  if (next !== key) setArrival({ section: next });
                }}
                open={(item, view) => {
                  const button = trigger.current;
                  if (!button?.isConnected) return;
                  trigger.current = null;
                  setPanel(undefined);
                  management.open(installationRef(item), button, view);
                }}
              />
            ) : (
              <PluginDialog
                panel={panel}
                management={management}
                mobile={mobile}
                data={data}
                close={() => setPanel(undefined)}
                saved={() => {
                  if (panel.mode !== "remove") setSearch("");
                  notify(
                    panel.mode === "create"
                      ? "已添加应用，请在「更多操作」中启用。"
                      : panel.mode === "remove"
                        ? "已从当前账号移除，外站数据不受影响。"
                        : "已保存应用。",
                  );
                  setPanel(undefined);
                }}
              />
            ))}
        </>
      ),
    };
  };
  return { ...section("plugins"), apps: section("apps"), arrival };
}
