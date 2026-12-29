import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { Check, ChevronsUpDown, Search, Settings2 } from "lucide-react";
import type { DesktopAgentId, LocalSnapshot } from "@best/desktop-sdk";
import { canStart, agentLabel, defaultChat } from "./engine-options";
import { AgentIcon } from "./management/agent-icon";
import { searchAgentPickerEntries } from "./management/agent-picker-search";
import styles from "./panel.module.css";

export function AgentPicker({
  ref,
  snapshot,
  current,
  projectId,
  disabled,
  cloudBusy,
  manage,
  start,
}: {
  ref?: Ref<{ open(): void }>;
  snapshot: LocalSnapshot;
  current?: DesktopAgentId;
  projectId?: string;
  disabled: boolean;
  cloudBusy?: boolean;
  manage(): void;
  start(id: DesktopAgentId, projectId?: string): void;
}) {
  const [open, setOpen] = useState(false);
  const [query, search] = useState("");
  const [selected, select] = useState<string>();
  const target = snapshot.projects.find((p) => p.id === (selected ?? projectId))
    ?? snapshot.projects[0];
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const options = [
    { id: "cloud" as const, name: "Best Cloud" },
    ...snapshot.agents.filter(canStart),
  ];
  const listed = searchAgentPickerEntries(options, query);
  const label = current
    ? agentLabel(current, snapshot.agents.find((a) => a.id === current)?.name)
    : "选择 Agent";
  function close() {
    setOpen(false);
    search("");
    select(undefined);
  }
  useImperativeHandle(ref, () => ({
    open() {
      if (!disabled) setOpen(true);
    },
  }), [disabled]);
  if (open && disabled) close();
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) close();
    }
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("blur", close);
    };
  }, [open]);
  return (
    <div
      ref={root}
      className={styles.picker}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !root.current?.contains(event.relatedTarget as Node)
        )
          close();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          close();
          trigger.current?.focus();
          event.preventDefault();
        }
        if (event.target instanceof HTMLSelectElement) return;
        if (open && ["ArrowDown", "ArrowUp"].includes(event.key)) {
          const buttons = Array.from(
            root.current?.querySelectorAll<HTMLButtonElement>(
              "[role=dialog] button:not(:disabled)",
            ) ?? [],
          );
          const index = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          buttons[
            event.key === "ArrowDown"
              ? (index + 1) % buttons.length
              : index <= 0
                ? buttons.length - 1
                : index - 1
          ]?.focus();
          event.preventDefault();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={label + "，选择 Agent 新建对话"}
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {current && <AgentIcon agent={current} size={17} />}
        <span>{label}</span>
        <ChevronsUpDown aria-hidden />
      </button>
      {open && (
        <div className={styles.popover} role="dialog" aria-label="选择 Agent">
          {target && (
            <label>
              项目
              <select
                aria-label="新对话所属项目"
                value={target.id}
                onChange={(event) => select(event.target.value)}
              >
                {snapshot.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.alias || project.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            <Search aria-hidden />
            <input
              autoFocus
              value={query}
              maxLength={100}
              placeholder="搜索 Agent"
              aria-label="搜索 Agent"
              onChange={(e) => search(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.nativeEvent.isComposing &&
                  listed[0] && !(cloudBusy && listed[0].id === "cloud")
                ) {
                  e.preventDefault();
                  close();
                  start(listed[0].id, target?.id);
                }
              }}
            />
          </label>
          <p>使用以下 Agent 新建对话</p>
          {listed.map((agent) => (
            <button
              key={agent.id}
              type="button"
              disabled={cloudBusy && agent.id === "cloud"}
              aria-current={agent.id === current || undefined}
              onClick={() => {
                close();
                start(agent.id, target?.id);
              }}
            >
              <AgentIcon agent={agent.id} />
              <span>{agent.name}</span>
              {defaultChat(snapshot) === agent.id && <small>默认</small>}
              {agent.id === current && <Check aria-hidden />}
            </button>
          ))}
          {!listed.length && <p>没有匹配的可用 Agent</p>}
          <button
            type="button"
            className={styles.manage}
            onClick={() => {
              close();
              manage();
            }}
          >
            <Settings2 aria-hidden />
            Agent 管理
          </button>
        </div>
      )}
    </div>
  );
}
