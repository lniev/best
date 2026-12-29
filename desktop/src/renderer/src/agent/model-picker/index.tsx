/// <reference types="vite/client" />
import { Popover } from "@base-ui/react/popover";
import type { LocalTask } from "@best/desktop-sdk";
import {
  Check,
  ChevronDown,
  LoaderCircle,
  RefreshCw,
  Search,
  Zap,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { AgentIcon } from "../management/agent-icon";
import {
  effortLabel,
  effortSliderLevels,
  type ModelChoice,
} from "./effort-levels";
import { EffortSlider } from "./effort-slider";
import styles from "./picker.module.css";

export { effortLabel, type ModelChoice };

type AgentId = LocalTask["agentId"];
type Props = {
  side?: boolean;
  agentName: string;
  agentId: AgentId;
  models: ModelChoice[];
  model?: ModelChoice;
  disabled: boolean;
  canRefresh: boolean;
  refreshing: boolean;
  refreshDisabled?: boolean;
  refresh(): void;
  onOpen?(): void;
  effort?: string;
  fast?: boolean;
  configure(value: { effort?: string; fast?: boolean }): void;
  choose(id: string): void;
  checkingEffort?: boolean;
  agents?: { id: AgentId; name: string; models?: ModelChoice[] }[];
  chooseAgent?(id: AgentId, modelId?: string): void;
};

function nameOf(model: ModelChoice) {
  return model.id === "default" ? "默认" : model.name;
}

// Only scroll the relevant list. scrollIntoView would also move the popup
// and the surrounding composer while Base UI measures their placement.
function reveal(item: HTMLButtonElement | null) {
  const list = item?.parentElement;
  if (!item || !list || list.scrollHeight <= list.clientHeight) return;
  const bounds = list.getBoundingClientRect();
  const row = item.getBoundingClientRect();
  if (row.top < bounds.top) list.scrollTop += row.top - bounds.top;
  else if (row.bottom > bounds.bottom)
    list.scrollTop += row.bottom - bounds.bottom;
}

function PickerContents({ picker, close }: { picker: Props; close(): void }) {
  const {
    agentId,
    agentName,
    agents,
    chooseAgent,
    model,
    models,
    disabled,
    refreshing,
    effort,
    fast,
    checkingEffort,
  } = picker;
  const selected = useRef<HTMLButtonElement>(null);
  const activeAgent = useRef<HTMLButtonElement>(null);
  // Show the rail whenever there is another Agent to switch to, and also
  // when the current Agent is retired/disabled so it can be left behind
  // even though only one other Agent is available.
  const canSwitch =
    !!chooseAgent &&
    !!agents &&
    (agents.length > 1 || !agents.some((agent) => agent.id === agentId));
  const rail = canSwitch ? agents : undefined;
  const [query, search] = useState("");
  const needle = query.trim().toLowerCase();
  const sources =
    needle && rail ? rail : [{ id: agentId, name: agentName, models }];
  const matches = sources.flatMap((owner) =>
    (owner.id === agentId ? models : (owner.models ?? []))
      .filter(
        (row) =>
          !needle ||
          [nameOf(row), row.id, owner.name, owner.id].some((value) =>
            value.toLowerCase().includes(needle),
          ),
      )
      .map((row) => ({ row, owner })),
  );
  const stops = effortSliderLevels(model);
  const footer = stops.length > 0 || model?.supportsFast || checkingEffort;
  const adjusting = disabled || checkingEffort;
  useLayoutEffect(() => {
    reveal(selected.current);
    reveal(activeAgent.current);
  }, [agentId, model?.id, models.length, needle]);
  return (
    <Popover.Popup
      data-model-picker=""
      className={styles.popup}
      initialFocus={(kind) =>
        kind === "keyboard" ? (selected.current ?? true) : false
      }
    >
      <header className={styles.header}>
        <label className={styles.search}>
          <Search size={14} aria-hidden />
          <input
            aria-label={rail ? "搜索所有模型和智能体" : "搜索模型"}
            type="search"
            autoComplete="off"
            maxLength={96}
            placeholder={rail ? "搜索所有模型和智能体…" : "搜索模型…"}
            value={query}
            onChange={(event) => search(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Enter") {
                event.preventDefault();
                if (matches.length === 1)
                  event.currentTarget
                    .closest("[data-model-picker]")
                    ?.querySelector<HTMLButtonElement>("button[data-model-id]")
                    ?.click();
              }
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                search("");
              }
            }}
          />
        </label>
        <Popover.Title>
          <bdi>{agentName} · 模型</bdi>
        </Popover.Title>
        {picker.canRefresh && (
          <button
            type="button"
            aria-label="刷新模型"
            title={
              picker.refreshDisabled ? "请在本机任务结束后刷新模型" : "刷新模型"
            }
            aria-busy={refreshing}
            disabled={disabled || refreshing || picker.refreshDisabled}
            onClick={picker.refresh}
          >
            <RefreshCw
              aria-hidden
              className={refreshing ? styles.spin : undefined}
            />
          </button>
        )}
      </header>
      <div className={styles.body}>
        {rail && (
          <div className={styles.rail} role="group" aria-label="切换 Agent">
            {rail.map((agent) => (
              <button
                type="button"
                key={agent.id}
                ref={agentId === agent.id ? activeAgent : undefined}
                data-agent-id={agent.id}
                title={agent.name}
                aria-label={agent.name}
                aria-pressed={agent.id === agentId}
                aria-description={
                  agent.id === agentId
                    ? "当前 Agent"
                    : "切换 Agent 或模型 · " + agent.name
                }
                disabled={disabled}
                onClick={() => {
                  search("");
                  if (agent.id !== agentId) chooseAgent?.(agent.id);
                }}
              >
                <AgentIcon agent={agent.id} size={17} />
              </button>
            ))}
          </div>
        )}
        <div className={styles.list} role="group" aria-label="模型">
          {matches.map(({ row: item, owner }) => (
            <button
              type="button"
              key={owner.id + "/" + item.id}
              ref={
                owner.id === agentId && model?.id === item.id
                  ? selected
                  : undefined
              }
              data-model-id={item.id}
              data-owner={owner.id}
              aria-pressed={owner.id === agentId && model?.id === item.id}
              disabled={disabled}
              title={nameOf(item)}
              onClick={() => {
                search("");
                if (owner.id !== agentId) {
                  chooseAgent?.(owner.id, item.id);
                  return;
                }
                if (model?.id === item.id) {
                  close();
                  return;
                }
                picker.choose(item.id);
                const pending =
                  item.efforts === undefined && agentId === "kimi";
                if (!item.efforts?.length && !item.supportsFast && !pending)
                  close();
              }}
            >
              <bdi>{nameOf(item)}</bdi>
              {needle && rail && <small>{owner.name}</small>}
              {owner.id === agentId && model?.id === item.id && (
                <Check aria-hidden />
              )}
            </button>
          ))}
          {!matches.length && (
            <span role="status">
              {refreshing
                ? "正在刷新…"
                : needle
                  ? "没有匹配的模型"
                  : "暂无可用模型"}
            </span>
          )}
        </div>
      </div>
      {footer && (
        <div className={styles.footer}>
          {stops.length > 0 ? (
            <EffortSlider
              key={agentId + "/" + model?.id}
              stops={stops}
              value={effort ?? "default"}
              disabled={adjusting}
              defaultLabel={
                model?.defaultEffort
                  ? effortLabel(model.defaultEffort, model)
                  : undefined
              }
              onChange={(value) =>
                picker.configure({
                  effort: value === "default" ? undefined : value,
                  fast,
                })
              }
            />
          ) : (
            checkingEffort && (
              <span className={styles.checking} role="status">
                <LoaderCircle aria-hidden className={styles.spin} />
                思考强度
              </span>
            )
          )}
          {model?.supportsFast && (
            <button
              type="button"
              aria-label="Fast"
              className={styles.fast}
              title="Fast · 加速响应，可能增加用量"
              aria-description="加速响应，可能增加用量"
              aria-pressed={!!fast}
              disabled={adjusting}
              onClick={() => picker.configure({ effort, fast: !fast })}
            >
              <Zap aria-hidden />
              Fast
            </button>
          )}
        </div>
      )}
    </Popover.Popup>
  );
}

export function ModelPicker(props: Props) {
  const { model, effort, fast, disabled, side, agents, agentName, agentId } =
    props;
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<Element>();
  const name = model ? nameOf(model) : "选择模型";
  const detail =
    effort && model?.efforts?.includes(effort)
      ? effortLabel(effort, model)
      : undefined;
  const showFast = fast && model?.supportsFast;
  const canSwitch = !!agents?.some((agent) => agent.id !== agentId);
  const parts = [name, detail, showFast && "Fast"];
  const title = (canSwitch ? [agentName, ...parts] : parts)
    .filter(Boolean)
    .join(" · ");
  const description = canSwitch
    ? [agentName, "切换 Agent 或模型", detail, showFast && "Fast"]
        .filter(Boolean)
        .join(" · ")
    : [side && name, detail, showFast && "Fast"].filter(Boolean).join(" · ") ||
      undefined;
  return (
    <div className={styles.host} ref={host} data-side-chat={side || undefined}>
      <Popover.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next && !open) {
            setPane(host.current?.closest("[data-model-pane]") ?? undefined);
            props.onOpen?.();
          }
        }}
      >
        <Popover.Trigger
          type="button"
          className={styles.trigger}
          aria-label={side ? "侧边聊天模型" : "选择模型 · " + name}
          aria-description={description}
          title={title}
          disabled={disabled && !open}
        >
          <AgentIcon agent={agentId} size={14} className={styles.agent} />
          <span className={styles.label}>
            <bdi>{name}</bdi>
          </span>
          {detail && <span>{detail}</span>}
          {showFast && <Zap aria-hidden className={styles.bolt} />}
          <ChevronDown aria-hidden />
        </Popover.Trigger>
        <Popover.Portal container={host}>
          <Popover.Positioner
            positionMethod="fixed"
            side="top"
            align="end"
            collisionBoundary={pane}
            collisionAvoidance={{
              side: "none",
              align: "shift",
              fallbackAxisSide: "none",
            }}
            sideOffset={4}
            collisionPadding={10}
            className={styles.position}
          >
            <PickerContents picker={props} close={() => setOpen(false)} />
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
