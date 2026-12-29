"use client";

import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  ChevronDown,
  Monitor,
  RefreshCw,
  Search,
  SearchX,
  Server,
  Settings,
  X,
} from "lucide-react";
import type { DiscoveredMcpList } from "@best/contracts";
import type { SkillDirectoryProps } from "../skills/skill-directory";
import directory from "../skills/skill-directory.module.css";
import type { McpManagement } from "./mcp-management";
import { McpDialog } from "./mcp-dialog";
import { McpAppData } from "./mcp-app-data";
import {
  connectionStatus,
  displayNames,
  useDiscoveredMcp,
  useMcpManagement,
  type McpPanel,
  type McpState,
} from "./use-mcp-management";
import ui from "./mcp-directory.module.css";

type Open = (panel: McpPanel, trigger: HTMLButtonElement) => void;
type Found = DiscoveredMcpList["servers"][number];

const transports = { stdio: "stdio", http: "HTTP", sse: "SSE", unknown: "类型未知" };
const tokenInfo =
  "按 o200k_base 估算工具名称、描述和参数结构。实际消耗取决于模型和本轮使用的工具。";

function toolTokenText(tokens: number | undefined) {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) return "";
  return `（约 ${Math.round(tokens).toLocaleString("en-US")} 个 Token）`;
}

const statuses = {
  ready: "已就绪",
  off: "已停用",
  unavailable: "暂不可用",
  blocked: "已阻止",
  idle: "待启动",
};
function detailsOf(found: Found) {
  return [
    found.sources.join("、"),
    transports[found.transport],
    statuses[found.status],
    found.toolNames && `${found.toolNames.length} 个工具`,
    toolTokenText(found.toolTokens),
    found.startupMs !== undefined && `启动 ${found.startupMs} ms`,
    found.memoryMiB !== undefined && `内存 ${Math.round(found.memoryMiB * 10) / 10} MiB`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function DiscoveredDetail({
  found,
  busy,
  refresh,
  onClose,
  refreshError,
}: {
  found: Found;
  busy: boolean;
  refresh?: () => void;
  onClose: () => void;
  refreshError?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    if (node && !node.open) node.showModal();
    return () => {
      if (node?.open) node.close();
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={ui.dialog}
      aria-label={`本机服务：${found.name}`}
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <header className={ui.heading}>
        <h2>{found.name}</h2>
        <button type="button" className={ui.close} aria-label="关闭" onClick={() => dialog.current?.close()}>
          <X size={18} aria-hidden />
        </button>
      </header>
      <dl className={ui.detail}>
        <dt>来源</dt>
        <dd>{found.sources.join("、") || "未知"}</dd>
        <dt>类型</dt>
        <dd>{transports[found.transport]}</dd>
        <dt>状态</dt>
        <dd>{statuses[found.status]}</dd>
        {found.reason && (
          <>
            <dt>失败原因</dt>
            <dd>{found.reason}</dd>
          </>
        )}
        <dt>工具</dt>
        <dd>
          {!found.toolNames ? (
            "尚未获取工具清单"
          ) : found.toolNames.length ? (
            <ul className={ui.tools}>
              {found.toolNames.map((name) => (
                <li key={name}>{name}</li>
              ))}
            </ul>
          ) : (
            "暂无工具"
          )}
          {toolTokenText(found.toolTokens) && (
            <small
              className={ui.tokenNote}
              title={tokenInfo}
              aria-label={tokenInfo}
            >
              {toolTokenText(found.toolTokens)}
            </small>
          )}
        </dd>
      </dl>
      {refreshError && (
        <p className={ui.warning} role="alert">
          {refreshError}
        </p>
      )}
      {refresh && (
        <button type="button" className={ui.reload} disabled={busy} onClick={refresh}>
          <RefreshCw size={15} aria-hidden />
          刷新工具
        </button>
      )}
    </dialog>
  );
}

function Connections({
  state,
  found,
  query,
  open,
  clear,
}: {
  state: McpState;
  found: ReturnType<typeof useDiscoveredMcp>;
  query: string;
  open: Open;
  clear: () => void;
}) {
  const { list, listError, error, notice, panel, busy, retry } = state;
  const { data: local, busy: localBusy, error: localError, run } = found;
  const { reload } = found;
  const displayName = displayNames(list ?? []);
  const [localTrigger, setLocalTrigger] = useState<HTMLButtonElement>();
  const [detailId, setDetailId] = useState<string>();
  const match = (text: string) => text.toLowerCase().includes(query);
  const items = list?.filter((item) => {
    const status = connectionStatus[item.status].toLowerCase();
    return (
      match(item.label) ||
      match(`远程 ${transports.http}`) ||
      match(status) ||
      (item.hasCredential && "已设凭据".includes(query))
    );
  });
  const localItems = local?.servers.filter((item) =>
    [item.name, ...item.sources, ...(item.toolNames ?? []), detailsOf(item)].some(match),
  );
  const plugins = local?.plugins.filter((item) =>
    [item.name, ...(item.toolNames ?? [])].some(match),
  );
  const warnings = local?.warnings.filter(Boolean) ?? [];
  const remoteLoading = !listError && !list;
  const localLoading = found.available && !localError && !local;
  const total = (items?.length ?? 0) + (localItems?.length ?? 0);
  const anyResult = total > 0;
  const detail = detailId ? local?.servers.find((item) => item.id === detailId) : undefined;
  const info =
    "开关仅影响 Best，不修改来源应用。启用后 Best 可启动服务、调用工具并将结果发送给模型。";
  const toolCountText = (count: number, tokens: number | undefined) =>
    `${count} 个工具${toolTokenText(tokens)}`;

  return (
    <>
      <section className={ui.group} aria-label="服务器">
        <h2 className={ui.heading}>
          <span>服务器</span>
          <button
            type="button"
            className={ui.icon}
            title="刷新服务器"
            aria-label="刷新服务器"
            disabled={busy || localBusy}
            onClick={() => {
              retry();
              reload();
            }}
          >
            <RefreshCw size={16} aria-hidden />
          </button>
        </h2>
        {!panel && error && (
          <p className={ui.warning} role="alert">
            {error}
          </p>
        )}
        {!panel && notice && (
          <p className={ui.info} role="status">
            {notice}
          </p>
        )}
        {warnings.length > 0 && (
          <ul className={ui.warning} role="alert">
            {warnings.map((text, index) => (
              <li key={index}>{text}</li>
            ))}
          </ul>
        )}
        {localError && (
          <div className={ui.warning} role="alert">
            <p>{localError}</p>
            <button type="button" onClick={reload} disabled={localBusy}>
              重试
            </button>
          </div>
        )}
        {listError && (
          <div className={ui.warning} role="alert">
            <p>{listError}</p>
            <button type="button" onClick={retry} disabled={busy}>
              重试
            </button>
          </div>
        )}
        {remoteLoading && localLoading ? (
          <div className={ui.empty} role="status">
            正在加载服务…
          </div>
        ) : anyResult ? (
          <ul className={ui.list} aria-label="我的 MCP 服务">
            {localItems?.map((item) => (
              <li key={`local:${item.id}`} className={ui.row}>
                <button
                  type="button"
                  className={ui.body}
                  aria-haspopup="dialog"
                  onClick={(event) => {
                    setLocalTrigger(event.currentTarget);
                    setDetailId(item.id);
                  }}
                >
                  <strong>
                    <bdi>{item.name}</bdi>
                  </strong>
                  <small>
                      <bdi title={item.toolNames ? tokenInfo : undefined}>
                      {[
                        ...item.sources,
                        transports[item.transport],
                        statuses[item.status],
                        item.toolNames &&
                          toolCountText(item.toolNames.length, item.toolTokens),
                        item.startupMs !== undefined && `启动 ${item.startupMs} ms`,
                        item.memoryMiB !== undefined &&
                          `内存 ${Math.round(item.memoryMiB * 10) / 10} MiB`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </bdi>
                  </small>
                </button>
                <div className={ui.actions}>
                  <button
                    type="button"
                    className={ui.icon}
                    title="查看详情"
                    aria-label={`查看详情：${item.name}`}
                    onClick={(event) => {
                      setLocalTrigger(event.currentTarget);
                      setDetailId(item.id);
                    }}
                  >
                    <Settings size={17} aria-hidden />
                  </button>
                  <button
                    type="button"
                    role="switch"
                    className={ui.switch}
                    aria-checked={item.enabled}
                    aria-label={`${item.enabled ? "停用" : "启用"} ${item.name}`}
                    disabled={localBusy || (item.status === "blocked" && !item.enabled)}
                    onClick={() => run({ op: "set", id: item.id, enabled: !item.enabled })}
                  />
                </div>
              </li>
            ))}
            {items?.map((item) => {
              const name = displayName(item);
              return (
                <li key={`remote:${item.connectionId}`} className={ui.row}>
                  <button
                    type="button"
                    className={ui.body}
                    aria-haspopup="dialog"
                    onClick={(event) => open({ mode: "detail", item }, event.currentTarget)}
                  >
                    <strong>{name}</strong>
                    <small title={item.toolCount !== undefined ? tokenInfo : undefined}>
                      {`远程 ${transports.http} · ${connectionStatus[item.status]}`}
                      {item.hasCredential ? " · 已设凭据" : ""}
                      {item.toolCount !== undefined &&
                        ` · ${toolCountText(item.toolCount, item.toolTokens)}`}
                    </small>
                  </button>
                  <div className={ui.actions}>
                    <button
                      type="button"
                      className={ui.icon}
                      title="服务详情"
                      aria-label={`服务详情：${name}`}
                      disabled={busy}
                      onClick={(event) => open({ mode: "detail", item }, event.currentTarget)}
                    >
                      <Settings size={17} aria-hidden />
                    </button>
                    <button
                      type="button"
                      role="switch"
                      className={ui.switch}
                      aria-checked={item.enabled}
                      aria-label={`${item.enabled ? "停用" : "启用"} ${name}`}
                      disabled={busy}
                      onClick={(event) => open({ mode: "toggle", item }, event.currentTarget)}
                    />
                  </div>
                </li>
              );
            })}
          </ul>
        ) : remoteLoading || localLoading ? (
          <div className={ui.empty} role="status">
            正在加载服务…
          </div>
        ) : !plugins?.length && !listError && !localError ? (
          <div className={ui.empty} role="status">
            {query ? <SearchX size={32} aria-hidden /> : <Server size={32} aria-hidden />}
            <strong>{query ? "未找到匹配的 MCP 服务器" : "还没有 MCP 服务器"}</strong>
            {query ? (
              <button type="button" onClick={clear}>
                清空搜索条件
              </button>
            ) : (
              <p>点击「添加」，连接你信任的远程 MCP 服务。</p>
            )}
          </div>
        ) : null}
        {(local?.servers.length ?? 0) > 0 && <p className={ui.info}>{info}</p>}
      </section>
      {plugins && plugins.length > 0 && (
        <section className={ui.group} aria-label="来自插件">
          <h2 className={ui.heading}>
            <span>来自插件</span>
          </h2>
          <ul className={ui.list} aria-label="来自插件的 MCP 工具">
            {plugins.map((item) => (
              <li key={`plugin:${item.id}`} className={ui.row}>
                <details className={ui.body}>
                  <summary>
                    <strong>
                      <bdi>{item.name}</bdi>
                    </strong>
                    <small>
                      {item.toolNames ? (
                        <bdi title={tokenInfo}>
                          {toolCountText(item.toolNames.length, item.toolTokens)}
                        </bdi>
                      ) : (
                        <bdi>尚未获取工具清单</bdi>
                      )}
                    </small>
                  </summary>
                  <ul className={ui.tools}>
                    {(item.toolNames ?? []).map((name) => (
                      <li key={name}>{name}</li>
                    ))}
                  </ul>
                </details>
              </li>
            ))}
          </ul>
        </section>
      )}
      {!query && (
        <McpAppData
          desktop={found.available}
          count={local?.appDataCount}
          disabled={busy || localBusy || !!panel || !!detail}
          clear={async () => {
            if (found.available) return run({ op: "clearCache" });
            state.clearWebCache();
            return true;
          }}
        />
      )}
      {detail && (
        <DiscoveredDetail
          key={detail.id}
          found={detail}
          busy={localBusy}
          refresh={
            detail.enabled && detail.status !== "blocked"
              ? () => run({ op: "refresh", id: detail.id })
              : undefined
          }
          refreshError={localError}
          onClose={() => {
            setDetailId(undefined);
            const button = localTrigger;
            setLocalTrigger(undefined);
            if (button?.isConnected && !button.disabled)
              button.focus({ preventScroll: true });
          }}
        />
      )}
    </>
  );
}

export function useMcpDirectory(
  userId: string,
  mobile: boolean,
  main: RefObject<HTMLElement | null>,
  refreshSkillTools: () => void,
  management?: McpManagement,
): SkillDirectoryProps["mcp"] {
  const state = useMcpManagement(userId, management, true);
  const found = useDiscoveredMcp(userId, state.active, management?.discovered);
  const { active, onChange, search, setSearch, show, panel, busy, list } = state;
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const add = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (panel || busy || !trigger.current) return;
    const frame = requestAnimationFrame(() => {
      const button = trigger.current;
      trigger.current = null;
      const target = button?.isConnected && !button.disabled ? button : main.current;
      target?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [panel, busy, main]);

  if (!management) return undefined;
  const remoteValues = list ?? [];
  const remoteName = displayNames(remoteValues);
  const data = found.data;
  function open(next: McpPanel, button: HTMLButtonElement) {
    if (busy) return;
    trigger.current = button;
    show(next);
  }
  function change(value: string) {
    setSearch(value);
    main.current?.scrollTo(0, 0);
    if (!value) input.current?.focus();
  }
  return {
    active,
    count:
      list !== undefined || data !== undefined
        ? (list?.length ?? 0) + (data?.servers.length ?? 0)
        : undefined,
    entries: [
      ...(found.data?.servers ?? []).map((item) => ({
        id: `local:${item.id}`,
        name: item.name,
        detail: detailsOf(item),
      })),
      ...(list ?? []).map((item) => ({
        id: `remote:${item.connectionId}`,
        name: remoteName(item),
        detail: `远程 ${transports.http} · ${connectionStatus[item.status]}`,
      })),
    ],
    onSearch: change,
    onChange(next) {
      onChange(next);
      if (active && !next && !busy && !panel) refreshSkillTools();
    },
    actions: (
      <>
        <Menu.Root>
          <Menu.Trigger ref={add} className={ui.add} disabled={busy} aria-label="添加">
            <span>添加</span>
            <ChevronDown size={16} aria-hidden />
          </Menu.Trigger>
          <Menu.Portal container={main}>
            <Menu.Positioner
              className={directory.positioner}
              positionMethod="fixed"
              align="end"
              sideOffset={5}
              collisionPadding={8}
            >
              <Menu.Popup className={directory.menu} aria-label="添加 MCP 服务">
                <Menu.Item
                  disabled={busy || !list}
                  onClick={() => {
                    const target = add.current;
                    trigger.current = target;
                    show({ mode: "create" });
                  }}
                >
                  远程 MCP 服务
                </Menu.Item>
                {management.openLocalManager && (
                  <Menu.Item
                    disabled={busy}
                    onClick={() => {
                      void Promise.resolve(state.openLocal()).then(() =>
                        found.reload(),
                      );
                    }}
                  >
                    <Monitor size={16} aria-hidden />
                    本机服务
                  </Menu.Item>
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </>
    ),
    toolbar: (
      <div className={ui.search}>
        <Search size={18} aria-hidden />
        <input
          ref={input}
          type="search"
          aria-label="搜索 MCP 服务器"
          placeholder="搜索 MCP 服务器"
          autoComplete="off"
          value={search}
          onChange={(event) => change(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && search && !event.nativeEvent.isComposing) {
              event.preventDefault();
              change("");
            }
          }}
        />
        {search && (
          <button type="button" className={ui.icon} aria-label="清空搜索" onClick={() => change("")}>
            <X size={17} aria-hidden />
          </button>
        )}
      </div>
    ),
    content: active && (
      <>
        <Connections
          state={state}
          found={found}
          query={search.trim().toLowerCase()}
          open={open}
          clear={() => change("")}
        />
        {panel && (
          <McpDialog key={panel.mode} state={state} panel={panel} mobile={mobile} />
        )}
      </>
    ),
  };
}
