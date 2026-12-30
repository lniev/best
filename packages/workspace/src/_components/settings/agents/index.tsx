// Detection groups and row expansion adapted from Orca 1.4.214
// settings/agents/launch/AgentDetectionCatalog.tsx (MIT, desktop/third-party/orca-LICENSE.txt).
import { RefreshCw, Search, X } from "lucide-react";
import { Fragment, useRef, useState, type ComponentType } from "react";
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

function matches(agent: Entry, filter: Filter) {
  if (filter === "全部") return true;
  if (filter === "可用") return agent.available && agent.enabled !== false;
  if (filter === "已禁用") return agent.enabled === false;
  return agent.group === filter;
}

function catalog({ desktop, models }: AgentManagementProps): Entry[] {
  const cloud: Entry = {
    id: "cloud",
    name: "Best Cloud",
    group: "内置",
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
  const lock = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const agents = catalog(props);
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

  async function request(command: AgentCommand) {
    if (!desktop || disabled || lock.current) return;
    lock.current = true;
    setPending(command);
    setScanned(false);
    try {
      const result = await desktop.request(command);
      if (result && command.op === "rescan") setScanned(true);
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
    <section className={styles.page} aria-label="Agent 管理中心">
      <div className={styles.content}>
        <header className={styles.heading}>
          <div>
            <h1>Agent 管理</h1>
            <p>
              {desktop
                ? "为这台设备选择默认 Agent。已有会话继续使用原来的 Agent 和模型。"
                : "查看当前账号可用的云端模型，或开始新的对话。"}
            </p>
          </div>
          {desktop && (
            <button
              type="button"
              className={styles.secondary}
              title="重新查找本机程序，不启动任务"
              disabled={disabled}
              onClick={() => void request({ op: "rescan" })}
            >
              <RefreshCw size={15} aria-hidden />
              <span role="status">
                {pending?.op === "rescan" ? "正在检测…" : "重新检测"}
              </span>
            </button>
          )}
        </header>
        {desktop && (
          <div className={styles.defaults}>
            <label>
              新会话默认 Agent
              <span>
                {defaultId && <desktop.Icon agent={defaultId} />}
                <select
                  aria-label="默认 Agent"
                  value={defaultId ?? ""}
                  disabled={disabled}
                  onChange={(event) => {
                    const agent = agents.find(
                      (row) => row.id === event.target.value,
                    );
                    if (
                      agent &&
                      matches(agent, "可用") &&
                      agent.id !== defaultId
                    )
                      void request({ op: "defaultAgent", agentId: agent.id });
                  }}
                >
                  {!defaultId && (
                    <option value="" disabled>
                      请选择可用的 Agent
                    </option>
                  )}
                  {agents.map((agent) => (
                    <option
                      key={agent.id}
                      value={agent.id}
                      disabled={!matches(agent, "可用")}
                    >
                      {agent.name}
                      {!matches(agent, "可用") && "（不可用）"}
                    </option>
                  ))}
                </select>
              </span>
            </label>
          </div>
        )}
        {!defaultId && (
          <p className={styles.notice} role="status">
            请启用可用的本机 Agent，或手动选择 Best Cloud。
          </p>
        )}
        {busy && (
          <p className={styles.notice} role="status">
            当前有任务正在进行，结束后可修改设置或新建会话。
          </p>
        )}
        {scanned && (
          <p className={styles.notice} role="status">
            检测完成，本机找到{" "}
            {agents.filter((a) => a.group === "已安装").length} 个外部 Agent。
          </p>
        )}
        {!!scheduled && (
          <p className={styles.notice} role="status">
            有 {scheduled} 个任务等待预约执行。禁用 Agent
            或更换启动程序会中断相关预约。
          </p>
        )}
        {desktop && (
          <div className={styles.toolbar}>
            <label className={styles.search}>
              <Search size={16} aria-hidden />
              <input
                ref={search}
                aria-label="搜索 Agent"
                placeholder="搜索名称、命令或缩写"
                type="search"
                autoComplete="off"
                value={query}
                maxLength={128}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setQuery("");
                    search.current?.focus();
                  }}
                >
                  <X size={15} aria-hidden />
                </button>
              )}
            </label>
            <div
              className={styles.filters}
              role="group"
              aria-label="按状态筛选"
            >
              {filters.map((name) => (
                <button
                  key={name}
                  type="button"
                  aria-pressed={filter === name}
                  onClick={() => setFilter(name)}
                >
                  {name}{" "}
                  <span>
                    {results.filter((item) => matches(item, name)).length}
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
        {!visible.length && (
          <div className={styles.empty} role="status">
            <p>
              {query ? "没有找到匹配的 Agent。" : "当前筛选条件下没有 Agent。"}
            </p>
            <button type="button" className={styles.secondary} onClick={reset}>
              查看全部
            </button>
          </div>
        )}
        {visible.map((agent, index) => (
          <Fragment key={agent.id}>
            {desktop &&
              !query.trim() &&
              agent.group !== visible[index - 1]?.group && (
                <h2>{agent.group}</h2>
              )}
            <AgentCatalogRow
              agent={agent}
              Icon={desktop?.Icon}
              models={props.models}
              expanded={expanded === agent.id}
              toggle={() => {
                if (agent.id === "cloud" && requestLogin) return requestLogin();
                setExpanded(expanded === agent.id ? undefined : agent.id);
              }}
              disabled={disabled}
              isDefault={!!desktop && defaultId === agent.id}
              pending={
                pending && "agentId" in pending && pending.agentId === agent.id
                  ? pending.op
                  : undefined
              }
              onChat={onChat}
              request={request}
              checkingModels={props.checkingModels}
              reloadModels={props.reloadModels}
            />
          </Fragment>
        ))}
        {desktop && (
          <p className={styles.footnote}>
            第三方 Agent
            使用各自的账号和数据策略。发送或预约任务时将直接启动所选程序。检查版本、登录或读取模型时也会运行本机程序。
          </p>
        )}
      </div>
    </section>
  );
}
