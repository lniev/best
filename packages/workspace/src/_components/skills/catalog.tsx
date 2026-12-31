"use client";

import {
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Button } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Menu } from "@best/ui/menu";
import { Tabs } from "@base-ui/react/tabs";
import { BookOpen, ChevronDown } from "lucide-react";
import { ManagementHeader, ManagementSearch } from "../management";
import { FeedbackState } from "../feedback";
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

export function DirectoryTabs({
  groups,
  disabled,
}: {
  groups: readonly Group[];
  disabled?: boolean;
}) {
  return (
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
            {count && (
              <span className={styles.count} aria-hidden>
                {count}
              </span>
            )}
          </Tabs.Tab>
        );
      })}
    </Tabs.List>
  );
}

export function DirectoryAdd(props: {
  disabled?: boolean;
  label: string;
  triggerRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const portalRef = useRef<HTMLDivElement | null>(null);
  return (
    <div ref={portalRef}>
      <Menu.Root modal={false}>
        <Menu.Trigger
          render={<Button />}
          ref={props.triggerRef}
          type="button"
          disabled={props.disabled}
          aria-label={props.label}
          title={props.label}
        >
          添加
          <ChevronDown aria-hidden />
        </Menu.Trigger>
        <Menu.Content
          container={portalRef}
          positioner={{ align: "end" }}
          aria-label={props.label}
          finalFocus={() => !document.querySelector("dialog[open]")}
        >
          {props.children}
        </Menu.Content>
      </Menu.Root>
    </div>
  );
}

function BrowseDialog({
  groups,
  onClose,
  choose,
  returnFocus,
}: {
  groups: Group[];
  onClose: () => void;
  choose: Choose;
  returnFocus: RefObject<HTMLButtonElement | null>;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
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

  return (
    <Dialog
      title="浏览目录"
      description="搜索已加载的项目，或选择分类查看全部。"
      onClose={onClose}
      initialFocus={searchRef}
      returnFocus={returnFocus}
      dismissOnBackdrop
    >
      <ManagementSearch
        className={styles.dialogSearch}
        inputRef={searchRef}
        label="搜索已加载的项目"
        placeholder="搜索名称或描述"
        value={query}
        onChange={setQuery}
        onEscape={onClose}
      />
      <div className={styles.chips} role="group" aria-label="分类">
        {groups.map((group) => {
          const count = countText(group);
          return (
            <Button
              key={group.id}
              variant="outline"
              size="sm"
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
              {LABELS[group.id]}
              {count && (
                <span className={styles.count} aria-hidden>
                  {count}
                </span>
              )}
            </Button>
          );
        })}
      </div>
      {results.length ? (
        <ul className={styles.results} aria-label="搜索结果">
          {results.map(({ category, entry }) => (
            <li key={category + ":" + entry.id}>
              <Button
                variant="ghost"
                className={styles.result}
                onClick={() => choose(category, entry.name, entry.skillSource)}
              >
                <span className={styles.resultMain}>
                  <bdi>{entry.name}</bdi>
                  <span>
                    {entry.skillSource === "device"
                      ? "本机技能"
                      : entry.skillSource === "personal"
                        ? "个人技能"
                        : LABELS[category]}
                  </span>
                </span>
                {entry.detail && (
                  <bdi className={styles.resultDetail}>{entry.detail}</bdi>
                )}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <FeedbackState tone="empty" title={trimmed ? "没有匹配的项目" : "暂无已加载的项目"} />
      )}
    </Dialog>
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
  const browseRef = useRef<HTMLButtonElement>(null);
  const canBrowse = groups.some((group) => !group.disabled);

  return (
    <div className={styles.directory}>
      <ManagementHeader
        title="插件"
        description="管理插件、应用、MCP 和技能"
        actions={
          <>
            <Button
              ref={browseRef}
              aria-haspopup="dialog"
              type="button"
              variant="outline"
              disabled={disabled || !canBrowse}
              onClick={() => setBrowseOpen(true)}
            >
              <BookOpen aria-hidden />
              浏览目录
            </Button>
            {actions}
          </>
        }
      />
      <div className={styles.tabRow}>
        <DirectoryTabs groups={groups} disabled={disabled} />
        {toolbar !== undefined ? (
          toolbar && <div className={styles.toolbar}>{toolbar}</div>
        ) : (
          <ManagementSearch
            label={searchLabel ?? SEARCH_PLACEHOLDER[active]}
            disabled={disabled}
            value={search}
            onChange={onSearch}
          />
        )}
      </div>
      {browseOpen && (
        <BrowseDialog
          groups={groups}
          returnFocus={browseRef}
          onClose={() => setBrowseOpen(false)}
          choose={(tab, query, source) => {
            setBrowseOpen(false);
            choose(tab, query, source);
          }}
        />
      )}
    </div>
  );
}
