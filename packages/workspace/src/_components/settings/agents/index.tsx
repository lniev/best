// Detection groups and row expansion adapted from Orca 1.4.214
// settings/agents/launch/AgentDetectionCatalog.tsx (MIT, desktop/third-party/orca-LICENSE.txt).
import { RefreshCw } from "lucide-react";
import { Button } from "@best/ui/button";
import {
  ManagementFilters,
  ManagementHeader,
  ManagementNotice,
  ManagementPage,
  ManagementSearch,
  ManagementSelect,
} from "../../management";
import { Fragment, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import type {
  AvailableModel,
  DesktopAgentId,
  LocalAgentInfo,
  LocalCommand,
} from "@best/contracts";
import { AgentCatalogRow } from "./agent-catalog-row";
import { useExtensionSlots } from "../../../session";
import styles from "./management.module.css";

export type AgentCommand = Extract<
  LocalCommand,
  {
    op:
      | "rescan"
      | "defaultAgent"
      | "defaultModel"
      | "models"
      | "agentEnabled"
      | "agentPath"
      | "probe";
  }
>;

export type AgentManagementProps = {
  models?: AvailableModel[];
  checkingModels: boolean;
  reloadModels(): void;
  onChat(agentId: DesktopAgentId): void;
  disabled: boolean;
  busy: boolean;
  desktop?: {
    agents: LocalAgentInfo[];
    defaultAgentId?: DesktopAgentId;
    scheduled: number;
    Icon: ComponentType<{ agent: DesktopAgentId; size?: number }>;
    search(entries: Entry[], query: string): Entry[];
    request(command: AgentCommand): Promise<boolean>;
  };
};

export type Entry = Omit<LocalAgentInfo, "id"> & {
  id: DesktopAgentId;
  group: "内置" | "已安装" | "未检测到";
};

const filters = ["全部", "可用", "已安装", "未检测到", "已禁用"] as const;
type Filter = (typeof filters)[number];

function selectable(agent: Entry) {
  return agent.available && agent.enabled !== false;
}

function matches(agent: Entry, filter: Filter) {
  if (filter === "全部") return true;
  // An installed agent may still need sign-in. Keep its login entry and
  // the default selector available, but match only rows labelled 可用.
  if (filter === "可用") return selectable(agent) && agent.login !== "signed-out";
  if (filter === "已禁用") return agent.enabled === false;
  return agent.group === filter;
}

function catalog({ desktop, models }: AgentManagementProps, needsLogin: boolean): Entry[] {
  const cloud: Entry = {
    id: "cloud",
    name: "Everon Cloud",
    group: "内置",
    login: needsLogin ? "signed-out" : undefined,
    available: true,
    resume: true,
    models: models ?? [],
  };
  if (!desktop) return [cloud];
  const rows = desktop.agents
    .filter((a) => a.id !== "best-local")
    .map((agent): Entry => ({
      ...agent,
      group: agent.available || agent.pathLabel ? "已安装" : "未检测到",
    }));
  return [
    cloud,
    ...rows.filter((row) => row.group === "已安装"),
    ...rows.filter((row) => row.group === "未检测到"),
  ];
}

export function AgentManagement(props: AgentManagementProps) {
  const { desktop, onChat, busy } = props;
  const requestLogin = useExtensionSlots()?.requestLogin;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("全部");
  const [expanded, setExpanded] = useState<DesktopAgentId | undefined>(
    desktop ? undefined : "cloud",
  );
  const [pending, setPending] = useState<AgentCommand>();
  const [scanned, setScanned] = useState(false);
  const [failed, setFailed] = useState(false);
  const lock = useRef(false);
  const restore = useRef<HTMLElement | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const agents = catalog(props, !!requestLogin);
  const defaultId = desktop
    ? desktop.defaultAgentId === "best-local"
      ? desktop.agents.find(
          (a) => a.id !== "best-local" && a.available && a.enabled !== false,
        )?.id
      : desktop.defaultAgentId
    : "cloud";
  const results = desktop ? desktop.search(agents, query) : agents;
  const visible = results.filter((agent) => matches(agent, filter));
  const disabled = busy || props.disabled || !!pending;
  const scheduled = desktop?.scheduled ?? 0;

  // Native controls can lose focus while the host applies a setting. Never
  // take it back if the user has moved on to a different row or dialog.
  useLayoutEffect(() => {
    if (disabled || !restore.current) return;
    const target = restore.current;
    restore.current = null;
    if (document.activeElement !== document.body) return;
    if (target.isConnected && !target.matches(":disabled"))
      target.focus({ preventScroll: true });
    else search.current?.focus({ preventScroll: true });
  }, [disabled]);

  async function request(command: AgentCommand) {
    if (!desktop || disabled || lock.current) return;
    lock.current = true;
    const source = document.activeElement;
    restore.current = source instanceof HTMLElement && source !== document.body ? source : null;
    setPending(command);
    setFailed(false);
    setScanned(false);
    try {
      const result = await desktop.request(command);
      if (result && command.op === "rescan") setScanned(true);
    } catch {
      setFailed(true);
    } finally {
      lock.current = false;
      setPending(undefined);
    }
  }

  function reset() {
    setQuery("");
    setFilter("全部");
    search.current?.focus();
  }

  return (
    <ManagementPage aria-label="Agent 管理中心">
      <ManagementHeader
        title="Agent 管理"
        description={desktop
          ? "选择新会话使用的默认 Agent，或调整这台设备上的程序和模型。"
          : "查看当前账号可用的云端模型，或开始新的对话。"}
        actions={desktop && (
          <Button
            type="button"
            variant="outline"
            title="重新查找本机程序，不启动任务"
            disabled={disabled}
            loading={pending?.op === "rescan"}
            onClick={() => void request({ op: "rescan" })}
          >
            <RefreshCw aria-hidden />重新检测
          </Button>
        )}
      />
      {desktop && (
        <label className={styles.defaults}>
          新会话默认 Agent
          <span>
            {defaultId && <desktop.Icon agent={defaultId} />}
            <ManagementSelect
              aria-label="默认 Agent"
              value={defaultId ?? ""}
              disabled={disabled}
              onChange={event => {
                const agent = agents.find(row => row.id === event.target.value);
                if (agent && selectable(agent) && agent.id !== defaultId)
                  void request({ op: "defaultAgent", agentId: agent.id });
              }}
            >
              {!defaultId && <option value="" disabled>请选择可用的 Agent</option>}
              {agents.map(agent => (
                <option key={agent.id} value={agent.id} disabled={!selectable(agent)}>
                  {agent.name}
                  {!selectable(agent) && "（不可用）"}
                </option>
              ))}
            </ManagementSelect>
          </span>
        </label>
      )}
      {!defaultId && (
        <ManagementNotice>请启用可用的本机 Agent，或手动选择 Everon Cloud。</ManagementNotice>
      )}
      {busy && (
        <ManagementNotice tone="progress">
          当前有任务正在进行，结束后可修改设置或新建会话。
        </ManagementNotice>
      )}
      {pending?.op === "rescan" && <ManagementNotice tone="progress">正在检测本机程序…</ManagementNotice>}
      {scanned && (
        <ManagementNotice tone="success">
          检测完成，本机找到 {agents.filter(a => a.group === "已安装").length} 个外部 Agent。
        </ManagementNotice>
      )}
      {failed && <ManagementNotice tone="danger">操作未完成，请检查当前设置后重试。</ManagementNotice>}
      {!!scheduled && (
        <ManagementNotice tone="warning">
          有 {scheduled} 个任务等待预约执行。禁用 Agent 或更换启动程序会中断相关预约。
        </ManagementNotice>
      )}
      {desktop && (
        <div className={styles.toolbar}>
          <ManagementSearch
            className={styles.search}
            inputRef={search}
            label="搜索 Agent"
            placeholder="搜索名称、命令或缩写"
            maxLength={128}
            value={query}
            onChange={setQuery}
          />
          <ManagementFilters<Filter>
            label="按状态筛选"
            options={filters.map(name => ({
              value: name,
              label: name,
              count: results.filter(item => matches(item, name)).length,
            }))}
            value={filter}
            onChange={setFilter}
          />
        </div>
      )}
      {!visible.length && (
        <ManagementNotice actions={<Button type="button" variant="outline" onClick={reset}>查看全部</Button>}>
          {query ? "没有找到匹配的 Agent。" : "当前筛选条件下没有 Agent。"}
        </ManagementNotice>
      )}
      <div className={styles.catalog}>
        {visible.map((agent, index) => (
          <Fragment key={agent.id}>
            {desktop &&
              !query.trim() &&
              agent.group !== visible[index - 1]?.group && (
                <h2 className={styles.group}>{agent.group}</h2>
              )}
            <AgentCatalogRow
              agent={agent}
              Icon={desktop?.Icon}
              models={props.models}
              loginRequired={agent.id === "cloud" && !!requestLogin}
              expanded={expanded === agent.id}
              toggle={() => {
                if (agent.id === "cloud" && requestLogin) return requestLogin();
                setExpanded(expanded === agent.id ? undefined : agent.id);
              }}
              disabled={disabled}
              isDefault={!!desktop && defaultId === agent.id}
              pending={
                pending && "agentId" in pending && pending.agentId === agent.id
                  ? pending
                  : undefined
              }
              onChat={onChat}
              request={request}
              checkingModels={props.checkingModels}
              reloadModels={props.reloadModels}
            />
          </Fragment>
        ))}
      </div>
      {desktop && (
        <p className={styles.footnote}>
          第三方 Agent 使用各自的账号和数据策略。发送或预约任务时将直接启动所选程序。检查版本、登录或读取模型时也会运行本机程序。
        </p>
      )}
    </ManagementPage>
  );
}
