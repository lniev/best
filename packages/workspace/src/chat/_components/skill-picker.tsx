import { SKILL_LIMITS } from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import { InputGroup, InputGroupInput } from "@best/ui/input-group";
import { Search, X } from "lucide-react";
import {
  useId, useLayoutEffect, useRef, useState, type ComponentProps,
  type KeyboardEvent, type ReactNode,
} from "react";
import type { useSkillPicker } from "../_hooks/use-skill-picker";
import styles from "./skill-picker.module.css";

type Picker = ReturnType<typeof useSkillPicker>;
type Entry = { id: string; name: string; slug: string; description?: string };

export function SkillSearch({ onKeyDown, ...props }: ComponentProps<"input">) {
  const composing = useRef(false);
  return (
    <InputGroup className={styles.search}>
      <Search aria-hidden />
      <InputGroupInput
        autoComplete="off"
        {...props}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) {
            event.stopPropagation();
            return;
          }
          onKeyDown?.(event);
        }}
      />
    </InputGroup>
  );
}

export function SkillOption({ item, meta, ...props }: {
  item: Entry;
  meta?: string;
} & ComponentProps<typeof Button>) {
  const details = "/" + item.slug + (meta ? " · " + meta : "");
  return (
    <Button type="button" variant="ghost" className={styles.option}
      title={item.name + " " + details + (item.description ? "\n" + item.description : "")}
      {...props}>
      <span><bdi>{item.name}</bdi> <small>{details}</small></span>
      {item.description && <span>{item.description}</span>}
    </Button>
  );
}

function SkillList<T extends Entry>({
  listId, text, items, highlighted, slash, onKeyDown, onChange, onChoose, onClose, busy, children,
}: {
  listId: string;
  text: string;
  items: readonly T[];
  highlighted?: T;
  slash?: boolean;
  onKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
  onChange(text: string): void;
  onChoose(item: T): void;
  onClose(): void;
  busy?: boolean;
  children?: ReactNode;
}) {
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);
  return (
    <section className={styles.picker} aria-label="选择本轮技能">
      <div className={styles.heading}>
        {slash ? (
          <>
            <Search aria-hidden />
            <span>搜索技能 · ↑↓ 选择，回车确认，Esc 保留原文</span>
          </>
        ) : (
          <SkillSearch
            autoFocus
            role="combobox"
            aria-label="搜索技能"
            placeholder="搜索技能名称、标识或描述"
            aria-controls={listId}
            aria-expanded
            aria-autocomplete="list"
            aria-activedescendant={highlighted && listId + highlighted.id}
            maxLength={SKILL_LIMITS.search}
            value={text}
            onChange={(event) => onChange(event.target.value)}
            onKeyDown={onKeyDown}
          />
        )}
        <IconButton type="button" aria-label="关闭技能选择" onClick={onClose}>
          <X aria-hidden />
        </IconButton>
      </div>
      <div className={styles.results}>
        <div id={listId} role="listbox" aria-label="已启用技能" aria-busy={busy}>
          {items.map((item) => (
            <SkillOption
              key={item.id}
              item={item}
              id={listId + item.id}
              ref={item === highlighted ? active : undefined}
              role="option"
              aria-selected={item === highlighted}
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChoose(item)}
            />
          ))}
        </div>
        {children ?? (!items.length && (
          <p role="status">{text.trim() ? "未找到匹配的已启用技能" : "暂无已启用的技能"}</p>
        ))}
      </div>
    </section>
  );
}

// For an already loaded catalog, including the isolated design lab.
// Server-backed search below delegates pagination and draft ownership to the chat hook.
export function SkillChooser({ items, onChoose, onClose }: {
  items: readonly Entry[];
  onChoose(id: string): void;
  onClose(): void;
}) {
  const listId = useId();
  const [text, setText] = useState("");
  const [index, move] = useState(0);
  const term = text.trim().toLowerCase();
  const rows = items.filter(row =>
    !term || [row.name, row.slug, row.description].some(part => part?.toLowerCase().includes(term)));
  const current = Math.min(index, rows.length - 1);
  return (
    <SkillList
      listId={listId}
      text={text}
      items={rows}
      highlighted={rows[current]}
      onChoose={item => onChoose(item.id)}
      onClose={onClose}
      onChange={value => { setText(value); move(0); }}
      onKeyDown={event => {
        const { key } = event;
        if (!["ArrowDown", "ArrowUp", "Enter", "Escape"].includes(key)) return;
        event.preventDefault();
        event.stopPropagation();
        if (key === "Escape") onClose();
        else if (key === "Enter") {
          if (!event.repeat && rows[current]) onChoose(rows[current].id);
        } else if (rows.length) move((current + (key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length);
      }}
    />
  );
}

export function SkillPicker({ picker, onKeyDown }: {
  picker: Picker;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}) {
  const { listId, search, slash, items, highlighted, busy, failed, query } = picker;
  if (!search) return null;
  return (
    <SkillList
      listId={listId}
      text={search.text}
      items={busy || failed ? [] : items}
      highlighted={highlighted}
      slash={slash}
      busy={busy}
      onChange={value => picker.open("button", value)}
      onKeyDown={onKeyDown}
      onChoose={picker.choose}
      onClose={picker.close}
    >
      {busy ? (
        <p role="status">正在加载技能…</p>
      ) : failed ? (
        <p role="alert">
          技能加载失败
          <Button type="button" variant="link" onClick={() => void query.refetch()}>重试</Button>
        </p>
      ) : items.length && query.hasNextPage ? (
        <Button
          type="button"
          variant="ghost"
          className={styles.more}
          disabled={query.isFetching}
          onClick={() => void query.fetchNextPage()}
        >
          {query.isFetchingNextPage ? "正在加载…" : query.isFetchNextPageError ? "加载失败，点击重试" : "加载更多技能"}
        </Button>
      ) : null}
    </SkillList>
  );
}
