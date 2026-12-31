import { useEffect, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from "react";
import { Check, ChevronDown, ChevronsUpDown, Settings2 } from "lucide-react";
import { Button } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import type { DesktopAgentId } from "@best/contracts";
import { ManagementSearch, ManagementSelect } from "../../_components/management";
import { searchAgentPickerEntries } from "./agent-picker-search";
import css from "./agent-picker.module.css";

type AgentOption = { id: DesktopAgentId; name: string; disabled?: boolean };
type AgentChooserProps = {
  ref?: Ref<{ open(): void }>;
  agents: readonly AgentOption[];
  current?: DesktopAgentId;
  defaultId?: DesktopAgentId;
  label: string;
  disabled?: boolean;
  intent?: "new" | "side" | "switch";
  projects?: readonly { id: string; name: string }[];
  projectId?: string;
  density?: "compact" | "inherit";
  renderIcon?(id: DesktopAgentId, size: number): ReactNode;
  onChoose(id: DesktopAgentId, projectId: string | null): void;
  onManage?(): void;
};

export function AgentChooser({
  ref, agents, current, defaultId, label, intent = "new", disabled, projects, projectId, renderIcon,
  density = "compact", onChoose, onManage,
}: AgentChooserProps) {
  const [open, setOpen] = useState(false);
  const [query, search] = useState("");
  const [selected, select] = useState<string>();
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const listed = searchAgentPickerEntries(agents, query);
  const target = selected ?? projectId ?? "";
  const valid = !target || projects?.some(project => project.id === target);
  const accessibleName = intent === "side" ? "侧边聊天 Agent" :
    intent === "switch" ? "切换 Agent" : label + "，选择 Agent 新建对话";
  const size = density === "inherit" ? undefined : density;

  function change(next: boolean) {
    if (next) {
      composing.current = false;
      search("");
      select(undefined);
    }
    setOpen(next);
  }

  useImperativeHandle(ref, () => ({
    open() { if (!disabled && !open) trigger.current?.click(); },
  }), [disabled, open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("blur", close);
    return () => window.removeEventListener("blur", close);
  }, [open]);
  if (open && disabled) setOpen(false);

  function choose(option: AgentOption) {
    if (!open || disabled || option.disabled || !valid) return;
    change(false);
    onChoose(option.id, target || null);
  }

  return (
    <Popover.Root open={open} onOpenChange={change}>
      <Popover.Trigger
        ref={trigger}
        render={<Button variant="ghost" type="button" className={css.trigger} data-density={size} />}
        aria-label={accessibleName}
        title={accessibleName}
        disabled={disabled}
      >
        {current && renderIcon?.(current, 16)}
        <span>{label}</span>
        {intent === "new" ? <ChevronDown aria-hidden /> : <ChevronsUpDown aria-hidden />}
      </Popover.Trigger>
      <Popover.Content
        aria-label="选择 Agent"
        className={css.popup}
        positioner={{ align: "start" }}
        data-density={size}
        initialFocus={field}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={event => {
          if (event.defaultPrevented || event.target instanceof HTMLSelectElement ||
              composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter" && event.target === field.current) {
            event.preventDefault();
            const first = listed.find(option => !option.disabled);
            if (!event.repeat && first) choose(first);
            return;
          }
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(
            "button[data-choice]:enabled",
          ));
          if (!options.length) return;
          event.preventDefault();
          const current = options.findIndex(node => node === event.target);
          const next = event.key === "ArrowDown" ? current + 1 : current <= 0 ? options.length - 1 : current - 1;
          options[next % options.length]?.focus();
        }}
      >
        <div className={css.filters}>
          <ManagementSearch label="搜索 Agent" value={query} onChange={search}
            maxLength={100} inputRef={field} onEscape={() => change(false)} />
          {!!projects?.length && (
            <label className={css.project}>
              项目
              <ManagementSelect aria-label="新对话所属项目" value={target} onChange={e => select(e.currentTarget.value)}>
                <option value="">无项目</option>
                {!valid && <option value={target} disabled>项目不可用，请重选</option>}
                {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
              </ManagementSelect>
            </label>
          )}
        </div>
        <div className={css.list} role="group" aria-label={intent === "new" ? "使用以下 Agent 新建对话" : "可用 Agent"}>
          {listed.map(option => (
            <Button key={option.id} type="button" variant="ghost" data-choice=""
              disabled={option.disabled || !valid || disabled} aria-current={option.id === current || undefined}
              onClick={() => choose(option)}>
              {renderIcon?.(option.id, 16)}
              <span>{option.name}</span>
              {option.id === defaultId && <small>默认</small>}
              {option.id === current && <Check aria-hidden />}
            </Button>
          ))}
          {!listed.length && <p role="status">没有匹配的可用 Agent</p>}
        </div>
        {onManage && (
          <footer>
            <Button variant="ghost" type="button" data-choice="" onClick={() => { change(false); onManage(); }}>
              <Settings2 aria-hidden />Agent 管理
            </Button>
          </footer>
        )}
      </Popover.Content>
    </Popover.Root>
  );
}
