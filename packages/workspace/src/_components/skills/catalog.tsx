"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import { BookOpen, ChevronDown, Search, X } from "lucide-react";
import styles from "./catalog.module.css";

export type Category = "plugins" | "apps" | "mcp" | "skills";
export type CatalogEntry = {
  id: string;
  name: string;
  detail?: string;
  skillSource?: "personal" | "device";
};
type Choose = (
  tab: Category,
  search?: string,
  source?: CatalogEntry["skillSource"],
) => void;
export type Group = {
  id: Category;
  count?: number;
  more?: boolean;
  deviceAvailable?: boolean;
  entries?: CatalogEntry[];
  disabled?: boolean;
};

const LABELS: Record<Category, string> = {
  plugins: "插件",
  apps: "应用",
  mcp: "MCP",
  skills: "技能",
};
const SEARCH_PLACEHOLDER: Record<Category, string> = {
  plugins: "搜索插件",
  apps: "搜索应用",
  mcp: "搜索 MCP",
  skills: "搜索技能",
};
const MAX_RESULTS = 60;

function countText(group: Group): string | null {
  if (typeof group.count !== "number") return null;
  return `${group.count}${group.more ? "+" : ""}`;
}

export function DirectoryAdd(props: {
  disabled?: boolean;
  label: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const portalRef = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={portalRef} className={styles.portal}>
      <Menu.Root modal={false}>
        <Menu.Trigger
          ref={props.triggerRef}
          type="button"
          className={styles.add}
          disabled={props.disabled}
          aria-label={props.label}
          title={props.label}
        >
          <span aria-hidden="true">添加</span>
          <ChevronDown size={14} aria-hidden="true" />
        </Menu.Trigger>
        <Menu.Portal container={portalRef}>
          <Menu.Positioner
            sideOffset={5}
            align="end"
            className={styles.positioner}
          >
            <Menu.Popup finalFocus={false} className={styles.popup}>
              {props.children}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}

function BrowseDialog(props: {
  groups: Group[];
  onClose: () => void;
  choose: Choose;
}) {
  const { groups, onClose, choose } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const [query, setQuery] = useState("");
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    searchRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
    };
  }, []);

  const trimmed = query.trim().toLowerCase();

  const results = useMemo(() => {
    const rows: Array<{ category: Category; entry: CatalogEntry }> = [];

    for (const group of groups) {
      if (group.disabled) continue;
      for (const entry of group.entries ?? []) {
        const haystack = `${entry.name} ${entry.detail ?? ""}`.toLowerCase();
        if (haystack.includes(trimmed))
          rows.push({ category: group.id, entry });
        if (rows.length >= MAX_RESULTS) return rows;
      }
    }
    return rows;
  }, [groups, trimmed]);

  const handleSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (
      event.key === "Escape" &&
      !event.nativeEvent.isComposing &&
      !composingRef.current
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (query) setQuery("");
      else onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={descId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className={styles.dialogPanel}>
        <div className={styles.dialogHead}>
          <h2 id={titleId} className={styles.dialogTitle}>
            浏览目录
          </h2>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="关闭"
            title="关闭"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <p id={descId} className={styles.dialogDesc}>
          搜索已加载的项目，或选择分类查看全部。
        </p>
        <div className={styles.dialogSearch}>
          <Search size={15} aria-hidden="true" className={styles.searchIcon} />
          <input
            ref={searchRef}
            type="search"
            className={styles.searchInput}
            value={query}
            placeholder="搜索名称或描述"
            aria-label="搜索已加载的项目"
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleSearchKey}
          />
          {query ? (
            <button
              type="button"
              className={styles.clear}
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => {
                setQuery("");
                searchRef.current?.focus();
              }}
            >
              <X size={13} aria-hidden="true" />
            </button>
          ) : null}
        </div>
        <div className={styles.dialogBody}>
          <div className={styles.chips} role="group" aria-label="分类">
            {groups.map((group) => {
              const count = countText(group);
              return (
                <button
                  key={group.id}
                  type="button"
                  className={styles.chip}
                  disabled={group.disabled}
                  onClick={() =>
                    choose(
                      group.id,
                      group.id === "skills" && group.deviceAvailable
                        ? undefined
                        : query,
                    )
                  }
                >
                  <bdi>{LABELS[group.id]}</bdi>
                  {count ? (
                    <span className={styles.count} aria-hidden="true">
                      {count}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
          {trimmed || results.length ? (
            results.length > 0 ? (
              <ul className={styles.results} aria-label="搜索结果">
                {results.map((row) => (
                  <li key={`${row.category}:${row.entry.id}`}>
                    <button
                      type="button"
                      className={styles.result}
                      onClick={() =>
                        choose(
                          row.category,
                          row.entry.name,
                          row.entry.skillSource,
                        )
                      }
                    >
                      <span className={styles.resultMain}>
                        <bdi className={styles.resultName}>
                          {row.entry.name}
                        </bdi>
                        <span className={styles.resultCategory}>
                          {row.entry.skillSource === "device"
                            ? "本机技能"
                            : row.entry.skillSource === "personal"
                              ? "个人技能"
                              : LABELS[row.category]}
                        </span>
                      </span>
                      {row.entry.detail ? (
                        <bdi className={styles.resultDetail}>
                          {row.entry.detail}
                        </bdi>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.empty}>没有匹配的项目</p>
            )
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

export function DirectoryHeader(props: {
  active: Category;
  groups: Group[];
  disabled: boolean;
  actions: ReactNode;
  search: string;
  onSearch: (s: string) => void;
  toolbar?: ReactNode;
  searchLabel?: string;
  choose: Choose;
}) {
  const {
    active,
    groups,
    disabled,
    actions,
    search,
    onSearch,
    toolbar,
    searchLabel,
    choose,
  } = props;
  const [browseOpen, setBrowseOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const browseRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const closeBrowse = useCallback(() => {
    setBrowseOpen(false);
    browseRef.current?.focus();
  }, []);

  const canBrowse = groups.some((group) => !group.disabled);

  return (
    <div className={styles.directory}>
      <div className={styles.titleRow}>
        <div className={styles.heading}>
          <h1 className={styles.title}>插件</h1>
          <p className={styles.subtitle}>管理插件、技能和 MCP</p>
        </div>
        <div className={styles.controls}>
          <button
            ref={browseRef}
            aria-haspopup="dialog"
            type="button"
            className={styles.browseButton}
            disabled={disabled || !canBrowse}
            onClick={() => setBrowseOpen(true)}
          >
            <BookOpen size={14} aria-hidden="true" />
            <span>浏览目录</span>
          </button>
          {actions}
        </div>
      </div>

      <div className={styles.tabRow}>
        <Tabs.List aria-label="扩展类型" className={styles.tabsList}>
          {groups.map((group) => {
            const count = countText(group);
            const unavailable = disabled || group.disabled;
            return (
              <Tabs.Tab
                key={group.id}
                value={group.id}
                disabled={unavailable}
                title={unavailable ? `${LABELS[group.id]}暂不可用` : undefined}
                className={styles.tab}
              >
                <bdi>{LABELS[group.id]}</bdi>
                {count ? (
                  <span className={styles.count} aria-hidden="true">
                    {count}
                  </span>
                ) : null}
              </Tabs.Tab>
            );
          })}
        </Tabs.List>

        {toolbar ? (
          <div className={styles.toolbar}>{toolbar}</div>
        ) : (
          <div className={styles.search}>
            <Search
              size={15}
              aria-hidden="true"
              className={styles.searchIcon}
            />
            <input
              ref={searchRef}
              type="search"
              className={styles.searchInput}
              disabled={disabled}
              value={search}
              placeholder={searchLabel ?? SEARCH_PLACEHOLDER[active]}
              aria-label={searchLabel ?? SEARCH_PLACEHOLDER[active]}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onSearch(event.target.value)}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              onKeyDown={(event) => {
                if (
                  event.key === "Escape" &&
                  !event.nativeEvent.isComposing &&
                  !composing
                ) {
                  event.preventDefault();
                  if (search) onSearch("");
                  else event.currentTarget.blur();
                }
              }}
            />
            {search ? (
              <button
                type="button"
                className={styles.clear}
                disabled={disabled}
                aria-label="清空搜索"
                title="清空搜索"
                onClick={() => {
                  onSearch("");
                  searchRef.current?.focus();
                }}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        )}
      </div>

      {browseOpen ? (
        <BrowseDialog
          groups={groups}
          onClose={closeBrowse}
          choose={(tab, query, source) => {
            setBrowseOpen(false);
            choose(tab, query, source);
            browseRef.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}
