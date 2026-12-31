"use client";

import {
  useRef, type ComponentProps, type ReactNode, type Ref, type RefObject,
} from "react";
import { AlertCircle, Check, CheckCircle2, ChevronDown, Info, Search, X } from "lucide-react";
import { Button, IconButton, type ButtonProps } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import styles from "./management.module.css";

type Tone = "neutral" | "success" | "warning" | "danger" | "progress";

export function ManagementPage({
  as: Element = "section", children, className, contentClassName, ...props
}: ComponentProps<"section"> & { as?: "main" | "section"; contentClassName?: string }) {
  return (
    <Element {...props} data-management-page="" className={[styles.page, className].filter(Boolean).join(" ")}>
      <div className={[styles.content, contentClassName].filter(Boolean).join(" ")}>{children}</div>
    </Element>
  );
}

export function ManagementHeader({ title, description, actions }: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className={styles.header} data-management-header="">
      <div>
        <h1>{title}</h1>
        {description && <div className={styles.description}>{description}</div>}
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </header>
  );
}

export function ManagementSearch({
  label, value, onChange, onEscape, placeholder = label, className, inputRef, ref, disabled, maxLength,
}: {
  label: string;
  value: string;
  onChange(value: string): void;
  onEscape?(): void;
  placeholder?: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  ref?: RefObject<HTMLInputElement | null>;
  className?: string;
  disabled?: boolean;
  maxLength?: number;
}) {
  const local = useRef<HTMLInputElement>(null);
  const input = inputRef ?? ref ?? local;
  const composing = useRef(false);
  return (
    <InputGroup className={[styles.search, className].filter(Boolean).join(" ")} data-management-search="">
      <Search aria-hidden />
      <InputGroupInput
        type="search"
        ref={input}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        maxLength={maxLength}
        autoComplete="off"
        spellCheck={false}
        onChange={event => onChange(event.currentTarget.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented || composing.current ||
              event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.stopPropagation();
          if (value) onChange("");
          else if (onEscape) onEscape();
          else event.currentTarget.blur();
        }}
      />
      {value && (
        <IconButton
          type="button"
          aria-label="清空搜索"
          title="清空搜索"
          disabled={disabled}
          onClick={() => {
            onChange("");
            input.current?.focus({ preventScroll: true });
          }}
        >
          <X aria-hidden />
        </IconButton>
      )}
    </InputGroup>
  );
}

export function ManagementFilters<T extends string>({ label, options, value, onChange, disabled }: {
  label: string;
  options: readonly { value: T; label: string; count?: number | string }[];
  value: T;
  onChange(value: T): void;
  disabled?: boolean;
}) {
  return (
    <div className={styles.filters} role="group" aria-label={label}>
      {options.map(option => (
        <Button type="button" variant="ghost" key={option.value}
          aria-pressed={value === option.value} disabled={disabled} onClick={() => onChange(option.value)}>
          {option.label}
          {option.count !== undefined && <span aria-hidden>{option.count}</span>}
        </Button>
      ))}
    </div>
  );
}

export function ManagementSelect({ className, ...props }: ComponentProps<"select">) {
  return <select {...props} className={[styles.select, className].filter(Boolean).join(" ")} />;
}

export function ManagementBadge({ tone = "neutral", children, ...props }: ComponentProps<"span"> & { tone?: Tone }) {
  return <span {...props} className={styles.badge} data-tone={tone}>{children}</span>;
}

export function ManagementNotice({
  tone = "neutral", children, actions, role, className, ...props
}: ComponentProps<"div"> & { tone?: Tone; actions?: ReactNode }) {
  const problem = tone === "warning" || tone === "danger";
  const Icon = problem ? AlertCircle : tone === "success" ? CheckCircle2 : Info;
  return (
    <div {...props} role={role ?? (problem ? "alert" : "status")}
      className={[styles.notice, className].filter(Boolean).join(" ")} data-tone={tone}>
      <Icon aria-hidden />
      <div>{children}</div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}

// Controlled by the owner. Opening a confirmation never changes the displayed
// value until the owner explicitly reports the committed state.
export function ManagementSwitch({
  label, checked, onCheckedChange, ...props
}: {
  label: string;
  checked: boolean;
  onCheckedChange(next: boolean, trigger: HTMLButtonElement): void;
  ref?: Ref<HTMLButtonElement>;
  disabled?: boolean;
  title?: string;
  id?: string;
  "aria-describedby"?: string;
}) {
  return (
    <Button {...props} type="button" variant="ghost" role="switch"
      aria-label={label} aria-checked={checked} className={styles.toggle}
      onClick={event => onCheckedChange(!checked, event.currentTarget)}>
      <span aria-hidden>{checked && <Check />}</span>
    </Button>
  );
}

// Keep the primary action and secondary controls as siblings. The whole row
// may contain a dialog anchor, switch or menu without nesting buttons.
export function ManagementRow({
  title, icon, badges, description, actions, trigger, children, className, ...props
}: Omit<ComponentProps<"div">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  badges?: ReactNode;
  actions?: ReactNode;
  trigger?: ButtonProps;
}) {
  const expanded = trigger?.["aria-expanded"];
  const label = (
    <>
      {icon && <span className={styles.icon}>{icon}</span>}
      <span className={styles.text}>
        <span className={styles.title}><bdi>{title}</bdi>{badges}</span>
        {description && <span className={styles.detail}>{description}</span>}
      </span>
      {expanded !== undefined && <ChevronDown aria-hidden className={styles.caret} />}
    </>
  );
  return (
    <div {...props} className={[styles.row, className].filter(Boolean).join(" ")} data-management-row="">
      <div className={styles.line}>
        {trigger ? (
          <Button {...trigger} type="button" variant="ghost" className={styles.entry}>{label}</Button>
        ) : <div className={styles.entry}>{label}</div>}
        {actions && <div className={styles.actions}>{actions}</div>}
      </div>
      {children}
    </div>
  );
}
