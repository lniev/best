"use client";

import { Button, IconButton } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import { Popover } from "@best/ui/popover";
import { Box, Check, ChevronDown, LoaderCircle, RefreshCw, Search, Zap } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { effortLabel, effortSliderLevels, type ModelChoice } from "./effort-levels";
import { EffortSlider } from "./effort-slider";
import styles from "./picker.module.css";

export { effortLabel, effortSliderLevels, orderEffortLevels, type ModelChoice } from "./effort-levels";
export { EffortSlider };

export type ModelPickerProps<Id extends string = string> = {
  side?: boolean;
  density?: "compact" | "inherit";
  agentName: string;
  agentId: Id;
  models: readonly ModelChoice[];
  model?: ModelChoice;
  displayName?: string;
  triggerLabel?: string;
  triggerTitle?: string;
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
  waitForEfforts?: boolean;
  explicitEfforts?: boolean;
  agents?: readonly { id: Id; name: string; models?: readonly ModelChoice[] }[];
  chooseAgent?(id: Id, modelId?: string): void;
  renderAgent?(id: Id, size: number): ReactNode;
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
  else if (row.bottom > bounds.bottom) list.scrollTop += row.bottom - bounds.bottom;
}

function navigate(event: KeyboardEvent, group: HTMLElement | null, fromSearch = false) {
  if (!group || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const { key } = event;
  if (key !== "ArrowDown" && key !== "ArrowUp" && (fromSearch || (key !== "Home" && key !== "End"))) return;
  const rows = Array.from(group.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
  if (!rows.length) return;
  const index = rows.findIndex(row => row === event.target);
  const next = key === "Home" ? 0 : key === "End" ? rows.length - 1 :
    key === "ArrowDown" ? (index + 1) % rows.length :
    index > 0 ? index - 1 : rows.length - 1;
  event.preventDefault();
  event.stopPropagation();
  rows[next].focus({ preventScroll: true });
  reveal(rows[next]);
}

function PickerContents<Id extends string>({
  picker, close,
}: { picker: ModelPickerProps<Id>; close(): void }) {
  const {
    agentId, agentName, agents, chooseAgent, model, models, disabled, refreshing,
    effort, fast, checkingEffort, renderAgent,
  } = picker;
  const selected = useRef<HTMLButtonElement>(null);
  const activeAgent = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const [query, search] = useState("");
  const needle = query.trim().toLowerCase();
  // A disabled/retired Agent must still be able to switch to the last available one.
  const rail = chooseAgent && agents?.some(agent => agent.id !== agentId) ? agents : undefined;
  const sources = needle && rail ? rail : [{ id: agentId, name: agentName, models }];
  const matches = sources.flatMap(owner =>
    (owner.id === agentId ? models : (owner.models ?? []))
      .filter(row => !needle || [nameOf(row), row.id, owner.name, owner.id]
        .some(value => value.toLowerCase().includes(needle)))
      .map(row => ({ row, owner })),
  );
  const stops = effortSliderLevels(model, !picker.explicitEfforts);
  const footer = stops.length > 0 || model?.supportsFast || checkingEffort;
  const adjusting = disabled || checkingEffort;
  const searchLabel = rail ? "搜索所有模型和智能体" : "搜索模型";
  useLayoutEffect(() => {
    reveal(selected.current);
    reveal(activeAgent.current);
    if (!selected.current && list.current) list.current.scrollTop = 0;
  }, [agentId, model?.id, models.length, needle]);

  function pick(item: ModelChoice, owner: Id) {
    if (disabled) return;
    search("");
    if (owner !== agentId) {
      chooseAgent?.(owner, item.id);
      return;
    }
    if (model?.id === item.id) {
      close();
      return;
    }
    picker.choose(item.id);
    const pending = item.efforts === undefined && picker.waitForEfforts;
    if (!item.efforts?.length && !item.supportsFast && !pending) close();
  }

  return (
    <Popover.Popup
      data-model-picker=""
      data-density={picker.density === "inherit" ? undefined : "compact"}
      className={styles.popup}
      initialFocus={kind => kind === "keyboard" ? (selected.current ?? true) : false}
    >
      <header className={styles.header}>
        <InputGroup className={styles.search}>
          <Search aria-hidden />
          <InputGroupInput
            aria-label={searchLabel}
            type="search"
            autoComplete="off"
            maxLength={96}
            placeholder={searchLabel + "…"}
            value={query}
            onChange={event => search(event.currentTarget.value)}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={event => {
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                event.stopPropagation();
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat && matches.length === 1) pick(matches[0].row, matches[0].owner.id);
              } else if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                search("");
              } else {
                navigate(event, list.current, true);
              }
            }}
          />
        </InputGroup>
        <Popover.Title title={agentName + " · 模型"}>
          <bdi>{agentName} · 模型</bdi>
        </Popover.Title>
        {picker.canRefresh && (
          <IconButton
            type="button"
            aria-label="刷新模型"
            title={picker.refreshDisabled ? "请在本机任务结束后刷新模型" : "刷新模型"}
            loading={refreshing}
            disabled={disabled || picker.refreshDisabled}
            onClick={picker.refresh}
          >
            <RefreshCw aria-hidden />
          </IconButton>
        )}
      </header>
      <div className={styles.body}>
        {rail && (
          <div className={styles.rail} role="group" aria-label="切换 Agent"
            onKeyDown={event => navigate(event, event.currentTarget)}>
            {rail.map(agent => (
              <IconButton
                type="button"
                key={agent.id}
                ref={agentId === agent.id ? activeAgent : undefined}
                data-agent-id={agent.id}
                title={agent.name}
                aria-label={agent.name}
                aria-pressed={agent.id === agentId}
                aria-description={agent.id === agentId ? "当前 Agent" : "切换 Agent 或模型 · " + agent.name}
                disabled={disabled}
                onClick={() => {
                  search("");
                  if (agent.id !== agentId) chooseAgent?.(agent.id);
                }}
              >
                {renderAgent?.(agent.id, 17) ?? <span aria-hidden>{agent.name.slice(0, 1)}</span>}
              </IconButton>
            ))}
          </div>
        )}
        <div ref={list} className={styles.list} role="group" aria-label="模型"
          aria-busy={refreshing || undefined} onKeyDown={event => navigate(event, event.currentTarget)}>
          {matches.map(({ row: item, owner }) => {
            const current = owner.id === agentId && model?.id === item.id;
            return (
              <Button
                variant="ghost"
                type="button"
                key={owner.id + "/" + item.id}
                ref={current ? selected : undefined}
                data-model-id={item.id}
                data-owner={owner.id}
                aria-pressed={current}
                disabled={disabled}
                title={nameOf(item)}
                onClick={() => pick(item, owner.id)}
              >
                <bdi>{nameOf(item)}</bdi>
                {needle && rail && <small>{owner.name}</small>}
                {current && <Check aria-hidden />}
              </Button>
            );
          })}
          {!matches.length && (
            <span role="status">{refreshing ? "正在刷新…" : needle ? "没有匹配的模型" : "暂无可用模型"}</span>
          )}
        </div>
      </div>
      {footer && (
        <footer className={styles.footer}>
          {stops.length > 0 ? (
            <EffortSlider
              key={agentId + "/" + model?.id}
              stops={stops}
              value={effort ?? "default"}
              disabled={adjusting}
              defaultLabel={model?.defaultEffort ? effortLabel(model.defaultEffort, model) : undefined}
              onChange={value => picker.configure({ effort: value === "default" ? undefined : value, fast })}
            />
          ) : checkingEffort && (
            <span className={styles.checking} role="status">
              <LoaderCircle aria-hidden className={styles.spin} />思考强度
            </span>
          )}
          {model?.supportsFast && (
            <Button
              variant="outline"
              type="button"
              aria-label="Fast"
              className={styles.fast}
              title="Fast · 加速响应，可能增加用量"
              aria-description="加速响应，可能增加用量"
              aria-pressed={!!fast}
              disabled={adjusting}
              onClick={() => picker.configure({ effort, fast: !fast })}
            >
              <Zap aria-hidden /><span>Fast</span>
            </Button>
          )}
        </footer>
      )}
    </Popover.Popup>
  );
}

export function ModelPicker<Id extends string>(props: ModelPickerProps<Id>) {
  const { model, effort, fast, disabled, side, agents, agentName, agentId } = props;
  const [open, setOpen] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const [pane, setPane] = useState<Element>();
  const name = model ? nameOf(model) : props.displayName ?? "选择模型";
  const detail = effort && model?.efforts?.includes(effort) && !(props.explicitEfforts && effort === "none")
    ? effortLabel(effort, model) : undefined;
  const showFast = fast && model?.supportsFast;
  const canSwitch = props.chooseAgent && agents?.some(agent => agent.id !== agentId);
  const parts = [name, detail, showFast && "Fast"];
  const title = (canSwitch ? [agentName, ...parts] : parts).filter(Boolean).join(" · ");
  const description = canSwitch
    ? [agentName, "切换 Agent 或模型", detail, showFast && "Fast"].filter(Boolean).join(" · ")
    : [side && name, detail, showFast && "Fast"].filter(Boolean).join(" · ") || undefined;
  return (
    <div className={styles.host} ref={host} data-side-chat={side || undefined}
      data-density={props.density === "inherit" ? undefined : "compact"}>
      <Popover.Root
        open={open}
        onOpenChange={next => {
          setOpen(next);
          if (next && !open) {
            setPane(host.current?.closest("[data-model-pane]") ?? undefined);
            props.onOpen?.();
          }
        }}
      >
        <Popover.Trigger
          render={<Button variant="ghost" type="button" />}
          className={styles.trigger}
          aria-label={props.triggerLabel ?? (side ? "侧边聊天模型" : "选择模型 · " + name)}
          aria-description={description}
          title={props.triggerTitle ?? title}
          disabled={disabled && !open}
        >
          {props.renderAgent?.(agentId, 14) ?? <Box aria-hidden />}
          <span className={styles.label}><bdi>{name}</bdi></span>
          {detail && <span className={styles.detail}>{detail}</span>}
          {showFast && <Zap aria-hidden className={styles.bolt} />}
          <ChevronDown aria-hidden />
        </Popover.Trigger>
        <Popover.Portal container={host}>
          <Popover.Positioner
            side="top"
            align="end"
            collisionBoundary={pane}
            collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
          >
            <PickerContents picker={props} close={() => setOpen(false)} />
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
