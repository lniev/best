"use client";

import { useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Menu } from "@best/ui/menu";
import { Monitor, Puzzle, RefreshCw, SearchX, Server, Settings } from "lucide-react";
import type { DiscoveredMcpList } from "@best/contracts";
import {
  ManagementBadge,
  ManagementNotice,
  ManagementRow,
  ManagementSearch,
  ManagementSwitch,
} from "../management";
import { FeedbackState } from "../feedback";
import { DirectoryAdd } from "../skills/catalog";
import type { SkillDirectoryProps } from "../skills/skill-directory";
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
type Plugin = DiscoveredMcpList["plugins"][number];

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

function statusTone(status: Found["status"] | keyof typeof connectionStatus) {
  switch (status) {
    case "ready":
    case "available":
      return "success";
    case "blocked":
    case "forbidden":
    case "unavailable":
      return "danger";
    case "disconnected":
      return "warning";
    default:
      return "neutral";
  }
}

function toolCountText(count: number, tokens: number | undefined) {
  return `${count} 个工具${toolTokenText(tokens)}`;
}

function detailsOf(found: Found, includeStatus = true) {
  return [
    found.sources.join("、"),
    transports[found.transport],
    includeStatus && statuses[found.status],
    found.toolNames && toolCountText(found.toolNames.length, found.toolTokens),
    found.startupMs !== undefined && `启动 ${found.startupMs} ms`,
    found.memoryMiB !== undefined && `内存 ${Math.round(found.memoryMiB * 10) / 10} MiB`,
  ]
    .filter(Boolean)
    .join(" · ");
}

function ToolNames({ names }: { names: string[] }) {
  return (
    <ul className={ui.tools} aria-label="工具清单">
      {names.map((name, index) => (
        <li key={index}><bdi>{name}</bdi></li>
      ))}
    </ul>
  );
}

function PluginTools({ item }: { item: Plugin }) {
  const [expanded, setExpanded] = useState(false);
  const panel = useId();
  return (
    <ManagementRow
      title={item.name}
      icon={<Puzzle aria-hidden />}
      description={<span title={tokenInfo}>{toolCountText(item.toolNames.length, item.toolTokens)}</span>}
      trigger={item.toolNames.length ? {
        "aria-expanded": expanded,
        "aria-controls": expanded ? panel : undefined,
        onClick: () => setExpanded(!expanded),
      } : undefined}
    >
      {expanded && <div id={panel}><ToolNames names={item.toolNames} /></div>}
    </ManagementRow>
  );
}

function DiscoveredDetail({
  found,
  busy,
  refresh,
  onClose,
  refreshError,
  returnFocus,
}: {
  found: Found;
  busy: boolean;
  refresh?: () => void;
  onClose: () => void;
  refreshError?: string;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Dialog
      title={<>本机服务：<bdi>{found.name}</bdi></>}
      onClose={onClose}
      busy={busy}
      returnFocus={returnFocus}
      dismissOnBackdrop
      footer={refresh && (
        <Button type="button" variant="outline" loading={busy} onClick={refresh}>
          <RefreshCw aria-hidden />刷新工具
        </Button>
      )}
    >
      <dl className={ui.detail}>
        <dt>来源</dt>
        <dd>{found.sources.join("、") || "未知"}</dd>
        <dt>类型</dt>
        <dd>{transports[found.transport]}</dd>
        <dt>状态</dt>
        <dd><ManagementBadge tone={statusTone(found.status)}>{statuses[found.status]}</ManagementBadge></dd>
        {found.reason && <><dt>原因</dt><dd>{found.reason}</dd></>}
        {found.startupMs !== undefined && <><dt>启动耗时</dt><dd>{found.startupMs} ms</dd></>}
        {found.memoryMiB !== undefined && <><dt>内存</dt><dd>{Math.round(found.memoryMiB * 10) / 10} MiB</dd></>}
        <dt>工具</dt>
        <dd>
          {found.toolNames
            ? <span title={tokenInfo}>{toolCountText(found.toolNames.length, found.toolTokens)}</span>
            : "尚未获取工具清单"}
        </dd>
      </dl>
      {!!found.toolNames?.length && <ToolNames names={found.toolNames} />}
      {refreshError && <ManagementNotice tone="danger">{refreshError}</ManagementNotice>}
    </Dialog>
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
  const localTrigger = useRef<HTMLButtonElement>(null);
  const scopeNote = useId();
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
  function inspect(item: Found, trigger: HTMLButtonElement) {
    localTrigger.current = trigger;
    setDetailId(item.id);
  }

  return (
    <>
      <section className={ui.group} aria-label="服务器">
        <div className={ui.heading}>
          <h2>服务器</h2>
          <IconButton
            type="button"
            title="刷新服务器"
            aria-label="刷新服务器"
            disabled={busy || localBusy}
            onClick={() => {
              retry();
              reload();
            }}
          >
            <RefreshCw aria-hidden />
          </IconButton>
        </div>
        {!panel && error && <ManagementNotice tone="danger">{error}</ManagementNotice>}
        {!panel && notice && <ManagementNotice tone="success">{notice}</ManagementNotice>}
        {warnings.length > 0 && (
          <ManagementNotice tone="warning">
            {warnings.map((text, index) => <span key={index} className={ui.warning}>{text}</span>)}
          </ManagementNotice>
        )}
        {localError && (
          <ManagementNotice tone="danger" actions={
            <Button type="button" variant="outline" size="sm" onClick={reload} disabled={localBusy}>
              重试
            </Button>
          }>{localError}</ManagementNotice>
        )}
        {listError && (
          <ManagementNotice tone="danger" actions={
            <Button type="button" variant="outline" size="sm" onClick={retry} disabled={busy}>
              重试
            </Button>
          }>{listError}</ManagementNotice>
        )}
        {anyResult ? (
          <ul className={ui.list} aria-label="我的 MCP 服务">
            {localItems?.map((item) => (
              <li key={`local:${item.id}`}>
                <ManagementRow
                  title={item.name}
                  icon={<Monitor aria-hidden />}
                  badges={<ManagementBadge tone={statusTone(item.status)}>{statuses[item.status]}</ManagementBadge>}
                  description={<bdi title={item.toolNames ? tokenInfo : undefined}>{detailsOf(item, false)}</bdi>}
                  trigger={{
                    "aria-haspopup": "dialog",
                    onClick: event => inspect(item, event.currentTarget),
                  }}
                  actions={
                    <>
                      <IconButton
                        type="button"
                        title="查看详情"
                        aria-label={`查看详情：${item.name}`}
                        aria-haspopup="dialog"
                        onClick={event => inspect(item, event.currentTarget)}
                      >
                        <Settings aria-hidden />
                      </IconButton>
                      <ManagementSwitch
                        label={`${item.enabled ? "停用" : "启用"} ${item.name}`}
                        aria-describedby={scopeNote}
                        checked={item.enabled}
                        disabled={localBusy || (item.status === "blocked" && !item.enabled)}
                        onCheckedChange={enabled => void run({ op: "set", id: item.id, enabled })}
                      />
                    </>
                  }
                />
              </li>
            ))}
            {items?.map((item) => {
              const name = displayName(item);
              return (
                <li key={`remote:${item.connectionId}`}>
                  <ManagementRow
                    title={name}
                    icon={<Server aria-hidden />}
                    badges={<ManagementBadge tone={statusTone(item.status)}>{connectionStatus[item.status]}</ManagementBadge>}
                    description={
                      <span title={item.toolCount !== undefined ? tokenInfo : undefined}>
                        远程 HTTP{item.hasCredential && " · 已设凭据"}
                        {item.toolCount !== undefined && ` · ${toolCountText(item.toolCount, item.toolTokens)}`}
                      </span>
                    }
                    trigger={{
                      "aria-haspopup": "dialog",
                      disabled: busy,
                      onClick: event => open({ mode: "detail", item }, event.currentTarget),
                    }}
                    actions={
                      <>
                        <IconButton
                          type="button"
                          title="服务详情"
                          aria-label={`服务详情：${name}`}
                          aria-haspopup="dialog"
                          disabled={busy}
                          onClick={event => open({ mode: "detail", item }, event.currentTarget)}
                        >
                          <Settings aria-hidden />
                        </IconButton>
                        <ManagementSwitch
                          label={`${item.enabled ? "停用" : "启用"} ${name}`}
                          checked={item.enabled}
                          disabled={busy}
                          onCheckedChange={(_, button) => open({ mode: "toggle", item }, button)}
                        />
                      </>
                    }
                  />
                </li>
              );
            })}
          </ul>
        ) : remoteLoading || localLoading ? (
          <FeedbackState tone="loading" title="正在加载服务…" />
        ) : !plugins?.length && !listError && !localError ? (
          <FeedbackState
            tone="empty"
            icon={query ? SearchX : Server}
            title={query ? "未找到匹配的 MCP 服务器" : "还没有 MCP 服务器"}
            description={!query && "点击「添加」，连接你信任的远程 MCP 服务。"}
            actions={!!query && (
              <Button type="button" variant="outline" onClick={clear}>清空搜索条件</Button>
            )}
          />
        ) : null}
        {!!localItems?.length && (
          <p id={scopeNote} className={ui.info}>
            本机开关仅影响 Everon，不修改来源应用。启用后 Everon 可启动服务、调用工具并将结果发送给模型。
          </p>
        )}
      </section>
      {!!plugins?.length && (
        <section className={ui.group} aria-label="来自插件">
          <div className={ui.heading}><h2>来自插件</h2></div>
          <ul className={ui.list} aria-label="来自插件的 MCP 工具">
            {plugins.map(item => <li key={item.id}><PluginTools item={item} /></li>)}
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
          returnFocus={localTrigger}
          onClose={() => setDetailId(undefined)}
        />
      )}
    </>
  );
}

export function useMcpDirectory(
  userId: string,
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
      <DirectoryAdd label="添加 MCP 服务" triggerRef={add} disabled={busy}>
        <Menu.Item
          disabled={busy || !list}
          onClick={() => {
            trigger.current = add.current;
            show({ mode: "create" });
          }}
        >
          <Server aria-hidden />远程 MCP 服务
        </Menu.Item>
        {management.openLocalManager && (
          <Menu.Item
            disabled={busy}
            onClick={() => {
              void Promise.resolve(state.openLocal()).then(() => found.reload());
            }}
          >
            <Monitor aria-hidden />本机服务
          </Menu.Item>
        )}
      </DirectoryAdd>
    ),
    toolbar: (
      <ManagementSearch
        inputRef={input}
        label="搜索 MCP 服务器"
        value={search}
        onChange={change}
      />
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
          <McpDialog key={panel.mode} state={state} panel={panel} />
        )}
      </>
    ),
  };
}
