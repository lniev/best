// Adapted from Orca 1.4.214 settings/agents/launch/AgentCatalogRow.tsx.
// MIT, see desktop/third-party/orca-LICENSE.txt.
import { useId, useLayoutEffect, useRef } from "react";
import { ChevronRight, Cloud, RefreshCw, SquarePen } from "lucide-react";
import type { AgentCommand, AgentManagementProps, Entry } from "./index";
import styles from "./management.module.css";

type RowProps = Pick<
  AgentManagementProps,
  "models" | "checkingModels" | "reloadModels" | "onChat"
> & {
  agent: Entry;
  Icon?: NonNullable<AgentManagementProps["desktop"]>["Icon"];
  isDefault: boolean;
  expanded: boolean;
  disabled: boolean;
  pending?: AgentCommand["op"];
  toggle(): void;
  request(command: AgentCommand): Promise<void>;
};

function loginLabel(agent: Entry) {
  if (agent.login === "signed-in") return "已登录";
  if (agent.login === "signed-out") return "未登录";
  return agent.checkedAt ? "无法确认登录状态" : "登录状态未检查";
}

function description(agent: Entry) {
  if (agent.id === "cloud") return "云端执行 · 使用平台模型";

  if (!agent.available && agent.reason) return agent.reason;
  return [
    agent.customPath ? "指定程序" : "自动检测",
    agent.pathLabel,
    agent.version,
    agent.checkedAt && loginLabel(agent),
  ]
    .filter(Boolean)
    .join(" · ");
}

function ProgramSettings({ agent, disabled, request, pending }: RowProps) {
  const {
    id,
    available,
    name,
    version,
    pathLabel,
    customPath,
    checkedAt,
    diagnostic,
  } = agent;
  if (id === "cloud") return null;
  const supportsProbe = id === "codex" || id === "claude";
  return (
    <>
      <div className={styles.setting}>
        <div>
          <h3>启动程序</h3>
          <p>
            {customPath ? "自定义路径" : "自动检测"} ·{" "}
            <bdi>{pathLabel || "未找到程序"}</bdi>
          </p>
        </div>
        <div className={styles.controls}>
          {customPath && (
            <button
              type="button"
              disabled={disabled}
              onClick={() =>
                void request({ op: "agentPath", agentId: id, reset: true })
              }
            >
              恢复自动检测
            </button>
          )}
          <button
            className={styles.secondary}
            type="button"
            disabled={disabled}
            onClick={() =>
              void request({ op: "agentPath", agentId: id, reset: false })
            }
          >
            {pending === "agentPath" ? "正在选择…" : "选择程序"}
          </button>
        </div>
      </div>
      {supportsProbe ? (
        <div className={styles.setting}>
          <div>
            <h3>版本与登录</h3>
            <p>
              {version ? (
                <bdi>{version}</bdi>
              ) : checkedAt ? (
                "未获取版本"
              ) : (
                "版本未检查"
              )}
              {" · "}
              {loginLabel(agent)}
            </p>
            {!!checkedAt && (
              <p>上次检查于 {new Date(checkedAt).toLocaleString("zh-CN")}</p>
            )}
            {diagnostic && (
              <p role="status">
                <bdi>{diagnostic}</bdi>
              </p>
            )}
          </div>
          <button
            type="button"
            className={styles.secondary}
            title={"运行 " + name + " 检查版本和登录状态"}
            disabled={disabled || !available || agent.enabled === false}
            onClick={() => void request({ op: "probe", agentId: id })}
          >
            {pending === "probe" ? "检查中…" : "检查版本与登录"}
          </button>
        </div>
      ) : (
        <p className={styles.unsupported}>
          此 Agent 暂不提供版本和登录检查，请在本机程序中查看。
        </p>
      )}
    </>
  );
}

function PlatformModels({
  models,
  checkingModels,
  disabled,
  reloadModels,
}: RowProps) {
  return (
    <section
      className={styles.platform}
      aria-label="平台模型"
      aria-busy={checkingModels}
    >
      <header>
        <h3>平台模型</h3>
        <button
          type="button"
          className={styles.secondary}
          disabled={disabled || checkingModels}
          onClick={reloadModels}
        >
          <RefreshCw size={14} aria-hidden />
          {checkingModels ? "刷新中…" : "刷新模型"}
        </button>
      </header>
      {models?.length ? (
        <ul>
          {models.map((model) => (
            <li key={model.id}>
              <bdi>{model.name}</bdi>
              {model.isDefault && <span>平台默认</span>}
            </li>
          ))}
        </ul>
      ) : (
        <p role="status">
          {checkingModels
            ? "正在读取模型…"
            : models
              ? "暂无可用的平台模型。"
              : "未能读取模型，请刷新重试。"}
        </p>
      )}
    </section>
  );
}

function ModelSettings(props: RowProps) {
  const { agent, disabled, pending, request } = props;
  const { id, models, defaultModelId = "default" } = agent;
  if (id === "cloud") return <PlatformModels {...props} />;
  const refreshable = agent.canListModels ?? id === "codex";
  const checking = pending === "models";
  const choices = models.filter((m) => m.id !== "default");

  const missing =
    defaultModelId !== "default" &&
    !choices.some((item) => item.id === defaultModelId);
  const blocked =
    disabled || checking || !agent.available || agent.enabled === false;

  return (
    <div className={styles.setting}>
      <div>
        <h3>默认模型</h3>
        {choices.length ? (
          <details className={styles.models}>
            <summary>查看 {choices.length} 个模型</summary>
            <ul>
              {choices.map((model) => (
                <li key={model.id}>
                  <bdi>{model.name}</bdi>
                </li>
              ))}
            </ul>
          </details>
        ) : (
          <p role="status">
            {checking ? "正在读取模型…" : "使用程序自身的默认模型"}
          </p>
        )}
        {refreshable && (
          <p>
            {agent.autoListModels
              ? "启动时自动准备，所有项目和会话共用。"
              : "确认刷新后，所有项目和会话共用这份列表。"}
          </p>
        )}
        {missing && <p>原默认模型不在当前列表中，请刷新或重新选择。</p>}
      </div>
      <div className={styles.controls}>
        <select
          aria-label={agent.name + " 默认模型"}
          disabled={blocked || (!choices.length && !missing)}
          value={defaultModelId}
          onChange={(event) => {
            const modelId = event.target.value;
            if (
              modelId === "default" ||
              choices.some((item) => item.id === modelId)
            )
              void request({ op: "defaultModel", agentId: id, modelId });
          }}
        >
          <option value="default">跟随程序默认</option>
          {missing && (
            <option disabled value={defaultModelId}>
              {defaultModelId}
            </option>
          )}
          {choices.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
        {refreshable && (
          <button
            type="button"
            className={styles.secondary}
            disabled={blocked}
            onClick={() => {
              void request({ op: "models", agentId: id });
            }}
          >
            <RefreshCw size={14} aria-hidden />
            {checking ? "刷新中…" : "刷新模型"}
          </button>
        )}
      </div>
    </div>
  );
}

export function AgentCatalogRow(props: RowProps) {
  const {
    agent,
    Icon,
    disabled,
    expanded,
    isDefault,
    onChat,
    toggle,
    request,
  } = props;
  const { id, name, available } = agent;
  const row = useRef<HTMLElement>(null);
  const wasExpanded = useRef(expanded);
  const panelId = useId();
  const enabled = agent.enabled !== false;
  const status = !enabled
    ? "已禁用"
    : agent.login === "signed-out"
      ? "未登录"
      : available
        ? "可用"
        : agent.group === "未检测到"
          ? "未检测到"
          : "不可用";
  const summary = description(agent);
  useLayoutEffect(() => {
    if (expanded && !wasExpanded.current)
      row.current?.scrollIntoView({ block: "nearest" });
    wasExpanded.current = expanded;
  }, [expanded]);

  return (
    <article className={styles.row} ref={row} data-agent={id}>
      <div className={styles.bar}>
        <button
          type="button"
          className={styles.disclosure}
          aria-label={name + " 设置"}
          aria-expanded={expanded}
          aria-controls={expanded ? panelId : undefined}
          onClick={toggle}
        >
          <ChevronRight size={14} className={styles.caret} aria-hidden />
          <span className={styles.icon}>
            {Icon ? (
              <Icon agent={id} size={21} />
            ) : (
              <Cloud size={21} aria-hidden />
            )}
          </span>
          <span className={styles.label}>
            <span>
              <bdi>{name}</bdi>
              {isDefault && <small>默认</small>}
            </span>
            <span title={summary}>
              <bdi>{summary}</bdi>
            </span>
          </span>
        </button>
        <span className={styles.status} data-active={status === "可用"}>
          {status}
        </span>
        <div className={styles.rowActions}>
          <button
            type="button"
            className={styles.chat}
            title={"用 " + name + " 新建会话"}
            aria-label={"用 " + name + " 新建会话"}
            onClick={() => onChat(id)}
            disabled={disabled || !enabled || !available}
          >
            <SquarePen size={15} aria-hidden />
            <span>新建会话</span>
          </button>
          {id === "cloud" ? (
            Icon && <span className={styles.reserved} />
          ) : (
            <button
              type="button"
              role="switch"
              aria-label={name + " 启用状态"}
              title={(enabled ? "禁用 " : "启用 ") + name}
              aria-checked={enabled}
              className={styles.switch}
              disabled={disabled}
              onClick={() =>
                void request({
                  op: "agentEnabled",
                  agentId: id,
                  enabled: !enabled,
                })
              }
            />
          )}
        </div>
      </div>
      {expanded && (
        <div className={styles.details} id={panelId}>
          <p>
            {agent.reason ||
              (id === "cloud"
                ? "使用当前 Best 账号和平台模型，记录保存在服务端。"
                : "使用程序自身的登录、权限和数据策略。更换启动程序可能影响旧会话的续接。")}
          </p>
          <ProgramSettings {...props} />
          <ModelSettings {...props} />
        </div>
      )}
    </article>
  );
}
