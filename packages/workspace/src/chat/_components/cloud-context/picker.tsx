import { Button } from "@best/ui/button";
import {
  ChevronLeft,
  ChevronRight,
  FileCode2,
  Folder,
  Slash,
  type LucideIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react";
import type { LocalContext } from "@best/contracts";
import { skillCommands, skillTail, type SlashSkills } from "./skill-options";
import { filterCommands, triggerAt } from "./triggers";
import styles from "./context.module.css";

export type Reference = Extract<LocalContext, { kind: "file" | "directory" }>;
export type Command = {
  skillId?: string;
  name: string;
  label: string;
  description?: string;
  icon?: LucideIcon;
  children?: Command[];
  run(): void;
};
type Option = Reference | Command;

export type PickerOptions = {
  bridge?: { searchContext(id: string, query: string): Promise<Reference[]> };
  skills?: SlashSkills;
  requestFolder?: () => void;
  field: RefObject<HTMLTextAreaElement | null>;
  draft: string;
  edit(value: string): void;
  commands: Command[];
  owner?: string;
  disabled: boolean;
};

type Cursor = { draft: string; start: number; end: number; scope: string };
type MenuProps = {
  id: string;
  field: PickerOptions["field"];
  options: Option[];
  status?: string;
  active: number;
  highlight(index: number): void;
  choose(item: Option): void;
  dismiss(): void;
  slash: boolean;
  parent?: Command;
  back(): void;
};

function Picker({
  id,
  field,
  options,
  status,
  active,
  highlight,
  choose,
  dismiss,
  slash,
  parent,
  back,
}: MenuProps) {
  const menu = useRef<HTMLDivElement>(null);
  // A manual popover stays in the composer's theme, outside the dock's
  // overflow clipping. The textarea remains the only keyboard focus owner.
  useLayoutEffect(() => {
    const host = field.current;
    const node = menu.current;
    if (!node || !host) return;
    const anchor = host.closest("[data-chat-composer]") ?? host;
    const place = () => {
      const box = anchor.getBoundingClientRect();
      if (!box.width || !box.height) {
        dismiss();
        return;
      }
      const width = Math.min(
        box.width,
        slash ? box.width : 480,
        window.innerWidth - 16,
      );
      node.style.width = width + "px";
      node.style.left =
        Math.max(8, Math.min(box.left, window.innerWidth - width - 8)) + "px";
      node.style.bottom = window.innerHeight - box.top + 4 + "px";
      node.style.maxHeight =
        Math.max(40, Math.min(slash ? 320 : 286, box.top - 12)) + "px";
    };
    node.showPopover?.();
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      if (node.hidePopover && node.matches(":popover-open")) node.hidePopover();
    };
  }, [field, dismiss, slash]);
  useLayoutEffect(() => {
    menu.current
      ?.querySelector("[aria-selected=true]")
      ?.scrollIntoView({ block: "nearest" });
  }, [active, options.length, parent?.name]);
  return (
    <div
      id={id}
      ref={menu}
      popover="manual"
      className={styles.menu}
      data-commands={slash}
      role="listbox"
      aria-label="输入建议"
      onMouseDown={(event) => event.preventDefault()}
    >
      {parent && (
        <Button variant="ghost"
          className={styles.back}
          type="button"
          tabIndex={-1}
          aria-label="返回上一级"
          onClick={back}
        >
          <ChevronLeft aria-hidden />
          <bdi>{parent.label}</bdi>
        </Button>
      )}
      {status ? (
        <div className={styles.empty} role="status">
          {status}
        </div>
      ) : (
        options.map((item, index) => {
          const command = "name" in item;
          const title = command ? "/" + item.name : item.path;
          const Icon = command
            ? (item.icon ?? Slash)
            : item.kind === "directory"
              ? Folder
              : FileCode2;
          const base = command ? item.label : title.split("/").at(-1);
          const info = command
            ? item.description
            : title === base
              ? item.kind === "directory"
                ? "目录"
                : "文件"
              : title;
          return (
            <Button variant="ghost"
              key={command && item.skillId ? "skill:" + item.skillId : title}
              type="button"
              tabIndex={-1}
              role="option"
              id={id + "-" + index}
              aria-selected={index === active}
              aria-haspopup={
                command && item.children?.length ? "listbox" : undefined
              }
              title={
                command
                  ? (item.description ?? item.label)
                  : item.kind === "directory"
                    ? title + "/"
                    : title
              }
              onPointerMove={() => highlight(index)}
              onClick={() => choose(item)}
            >
              <Icon aria-hidden />
              <span>
                <bdi>
                  {base}
                  {!command && item.kind === "directory" ? "/" : ""}
                </bdi>
                {info && (
                  <small>
                    <bdi>{info}</bdi>
                  </small>
                )}
              </span>
              {command && !!item.children?.length && (
                <ChevronRight className={styles.chevron} aria-hidden />
              )}
              {!command && index === active && <kbd>↵</kbd>}
            </Button>
          );
        })
      )}
    </div>
  );
}

export function usePicker(
  {
    field,
    bridge,
    draft,
    edit,
    commands,
    skills,
    owner,
    disabled,
    requestFolder,
  }: PickerOptions,
  projectId: string | undefined,
  add: (item: Reference) => boolean,
) {
  const id = useId();
  const composing = useRef(false);
  const lastCaret = useRef<Cursor | undefined>(undefined);
  const [cursor, track] = useState<Cursor>();
  const dismiss = useCallback(() => track(undefined), []);
  const [index, highlight] = useState(0);
  const [submenu, openSubmenu] = useState<string>();
  const [results, store] = useState<{
    key: string;
    rows: Reference[];
    failed?: boolean;
  }>();
  const scope = JSON.stringify([owner, projectId]);
  const enabled = !disabled && !!owner && !!projectId;
  const candidate =
    enabled && cursor?.draft === draft && cursor.scope === scope
      ? triggerAt(draft, cursor.start, cursor.end, !!skills)
      : null;
  const trigger =
    (candidate?.type === "command" && !commands.length && !skills) ||
    (candidate?.type === "mention" && !bridge)
      ? null
      : candidate;
  const query = trigger?.type === "mention" ? trigger.query : null;
  const key = JSON.stringify([scope, query]);
  if (results && results.key !== key) store(undefined);
  const result = results?.key === key ? results : undefined;
  const root =
    trigger?.type === "command"
      ? [
          ...(trigger.start === 0
            ? filterCommands(commands, trigger.query)
            : []),
          ...skillCommands(skills, trigger.query),
        ]
      : [];
  const parent = submenu
    ? root.find((item) => item.name === submenu && item.children?.length)
    : undefined;
  if (submenu && !parent) openSubmenu(undefined);
  const options: Option[] =
    trigger?.type === "command"
      ? (parent?.children ?? root)
      : requestFolder
        ? [{ kind: "directory", path: "选择本地文件夹" }]
        : (result?.rows ?? []);
  const active = Math.min(index, Math.max(0, options.length - 1));
  const status = options.length
    ? undefined
    : query === null
      ? "没有匹配的命令"
      : query.length > 256
        ? "请输入更短的文件名"
        : !result
          ? "正在查找项目文件…"
          : result.failed
            ? "无法读取项目，请检查目录授权。"
            : "没有匹配的文件或目录";
  useEffect(() => {
    if (
      !bridge ||
      requestFolder ||
      !projectId ||
      query === null ||
      query.length > 256
    )
      return;
    let current = true;
    // As in Orca use-native-chat-mention-files.ts, avoid any catalog work
    // while closed and present at most the 20 highest-ranked paths.
    const timer = setTimeout(() => {
      void bridge.searchContext(projectId, query).then(
        (rows) => {
          if (current) store({ key, rows: rows.slice(0, 20) });
        },
        () => {
          if (current) store({ key, rows: [], failed: true });
        },
      );
    }, 65);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [bridge, projectId, query, key, requestFolder]);

  function update(e: SyntheticEvent<HTMLTextAreaElement>) {
    const node = e.currentTarget;
    if (composing.current || !enabled || document.activeElement !== node)
      return;
    const position = {
      draft: node.value,
      start: node.selectionStart,
      end: node.selectionEnd,
      scope,
    };
    // Chromium reports a synthetic select on key-up after a prevented arrow
    // key. A stationary caret must not reset the highlight or reopen Escape.
    const prior = lastCaret.current;
    if (
      e.type === "select" &&
      prior?.scope === scope &&
      position.start === prior.start &&
      position.end === prior.end &&
      position.draft === prior.draft
    )
      return;
    lastCaret.current = position;
    track(position);
    openSubmenu(undefined);
    highlight(0);
  }

  function back() {
    highlight(
      Math.max(
        0,
        root.findIndex((item) => item.name === submenu),
      ),
    );
    openSubmenu(undefined);
  }

  function choose(item: Option) {
    const node = field.current;
    if (
      !node ||
      !trigger ||
      node.readOnly ||
      composing.current ||
      node.value !== draft ||
      node.selectionStart !== trigger.end ||
      node.selectionStart !== node.selectionEnd
    )
      return;
    if ("name" in item && !parent && item.children?.length) {
      openSubmenu(item.name);
      highlight(0);
      return;
    }
    if (requestFolder && !("name" in item)) {
      dismiss();
      requestFolder();
      return;
    }
    if (!("name" in item) && !add(item)) return;
    const rest = draft.slice(
      "name" in item && item.skillId
        ? skillTail(draft, trigger.end, trigger.query, item.name, item.label)
        : trigger.end,
    );
    const prefix = draft.slice(0, trigger.start);
    const next =
      prefix + (!prefix || /\s$/.test(prefix) ? rest.replace(/^ /, "") : rest);
    track(undefined);
    edit(next);
    if ("name" in item) {
      item.run();
      if (!item.skillId) return;
    }
    requestAnimationFrame(() => {
      if (field.current === node && node.value === next && node.isConnected) {
        node.focus();
        node.setSelectionRange(prefix.length, prefix.length);
      }
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      composing.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    )
      return true;
    if (
      !trigger ||
      event.shiftKey ||
      event.ctrlKey ||
      event.altKey ||
      event.metaKey
    )
      return false;
    const focused = options[active];
    if (parent && (event.key === "Escape" || event.key === "ArrowLeft")) {
      event.preventDefault();
      event.stopPropagation();
      back();
    } else if (
      event.key === "ArrowRight" &&
      !parent &&
      focused &&
      "name" in focused &&
      focused.children?.length
    ) {
      event.preventDefault();
      choose(focused);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      track(undefined);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      if (options.length)
        highlight(
          (active + (event.key === "ArrowDown" ? 1 : -1) + options.length) %
            options.length,
        );
    } else if (event.key === "Enter" || event.key === "Tab") {
      if (event.key === "Tab" && !options.length) return false;
      event.preventDefault();
      if (!event.repeat && options[active]) choose(options[active]);
      else if (status && (query === null || result)) track(undefined);
    } else return false;
    return true;
  }

  return {
    menuOpen: !!trigger,
    menu: trigger && (
      <Picker
        id={id}
        field={field}
        options={options}
        status={status}
        active={active}
        highlight={highlight}
        choose={choose}
        dismiss={dismiss}
        slash={trigger.type === "command"}
        parent={parent}
        back={back}
      />
    ),
    onKeyDown,
    textareaProps: {
      "aria-autocomplete": "list" as const,
      "aria-controls": trigger ? id : undefined,
      "aria-activedescendant":
        trigger && options[active] ? id + "-" + active : undefined,
      onInput: update,
      onSelect: update,
      onFocus: update,
      onBlur() {
        composing.current = false;
        track(undefined);
      },
      onCompositionStart() {
        composing.current = true;
        track(undefined);
      },
      onCompositionEnd(e: SyntheticEvent<HTMLTextAreaElement>) {
        composing.current = false;
        update(e);
      },
    },
  };
}
