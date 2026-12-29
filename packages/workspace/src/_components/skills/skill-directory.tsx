"use client";

import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { Menu } from "@base-ui/react/menu";
import { Tabs } from "@base-ui/react/tabs";
import type { SkillSummary } from "@best/contracts";
import {
  Ellipsis,
  Layers,
  Pencil,
  Power,
  SearchX,
  Trash2,
  Zap,
} from "lucide-react";
import type { useSkillList } from "./use-skill-list";
import { useExtensionSlots, useSession } from "../../session";
import {
  LocalSkillDirectory,
  LocalSkillRefresh,
  type LocalSkills,
} from "./local-skill-directory";
import { skillDirectoryIcon } from "./skill-directory-icon";
import styles from "./skill-directory.module.css";

import {
  DirectoryHeader,
  type Category,
  type CatalogEntry,
  type Group,
} from "./catalog";
export type DirectorySection = {
  actions: ReactNode;
  content: ReactNode;
  search: string;
  onSearch: (s: string) => void;
  count?: number;
  entries?: CatalogEntry[];
};
export type SkillDirectoryAction = "enabled" | "autoTrigger" | "delete";

export type SkillDirectoryProps = {
  state: Pick<
    ReturnType<typeof useSkillList>,
    | "skills"
    | "search"
    | "loading"
    | "loadingMore"
    | "hasMore"
    | "more"
    | "error"
    | "retry"
  >;
  disabled: boolean;
  onSearch: (value: string) => void;
  onSelect: (id: string | null, trigger: HTMLButtonElement) => void;
  onAction: (
    skill: SkillSummary,
    action: SkillDirectoryAction,
    trigger: HTMLButtonElement,
  ) => void;
  renderCaption?: (content: ReactNode) => ReactNode;
  importSlot?: ReactNode;
  notice?: ReactNode;
  scrollRef?: Ref<HTMLElement>;
  localSkills?: LocalSkills;
  pluginVisit?: number;
  pluginReturn?: { readonly current: "plugins" | "apps" };
  plugins?: DirectorySection & {
    apps?: DirectorySection;
    arrival?: { section: "plugins" | "apps" };
  };
  mcp?: {
    active: boolean;
    onChange: (active: boolean) => void;
    content: ReactNode;
    actions?: ReactNode;
    toolbar?: ReactNode;
    count?: number;
    entries?: CatalogEntry[];
    onSearch?: (value: string) => void;
  };
};

function SkillLabel({ skill }: { skill: SkillSummary }) {
  const { Icon, tone } = skillDirectoryIcon(skill);
  return (
    <>
      <span className={styles.icon} data-tone={tone}>
        <Icon aria-hidden />
      </span>
      <span className={styles.detail}>
        <span className={styles.name}>
          <bdi>{skill.name}</bdi>
          {skill.autoTrigger && <small title="允许自动匹配">自动</small>}
          {!skill.enabled && <small>已停用</small>}
        </span>
        <bdi className={styles.description}>
          {skill.description || skill.slug}
        </bdi>
      </span>
    </>
  );
}

function SkillEntries({
  state: { skills },
  disabled,
  onSelect,
  onAction,
}: Pick<SkillDirectoryProps, "state" | "disabled" | "onSelect" | "onAction">) {
  const [menu] = useState(() => Menu.createHandle<SkillSummary>());
  const portal = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  function run(skill: SkillSummary, action: SkillDirectoryAction | "edit") {
    const button = trigger.current;
    if (!button?.isConnected || disabled) return;
    if (action === "edit") onSelect(skill.id, button);
    else onAction(skill, action, button);
  }

  return (
    <>
      <ul className={styles.grid} aria-label="我的技能">
        {skills.map((skill) => (
          <li key={skill.id} className={styles.row}>
            <button
              type="button"
              className={styles.entry}
              title={`${skill.name} · ${skill.slug}`}
              disabled={disabled}
              aria-haspopup="dialog"
              onClick={(event) => onSelect(skill.id, event.currentTarget)}
            >
              <SkillLabel skill={skill} />
            </button>
            <Menu.Trigger
              className={styles.manage}
              handle={menu}
              payload={skill}
              disabled={disabled}
              aria-label={`管理技能：${skill.name}`}
              title="更多操作"
            >
              <Ellipsis size={21} aria-hidden />
            </Menu.Trigger>
          </li>
        ))}
      </ul>
      <div ref={portal} />
      <Menu.Root
        handle={menu}
        onOpenChange={(open, details) => {
          if (open && details.trigger instanceof HTMLButtonElement)
            trigger.current = details.trigger;
        }}
      >
        {({ payload: skill }) =>
          skill && (
            <Menu.Portal container={portal}>
              <Menu.Positioner
                className={styles.positioner}
                positionMethod="fixed"
                align="end"
                sideOffset={5}
                collisionPadding={8}
              >
                <Menu.Popup className={styles.menu} aria-label="技能操作">
                  <Menu.Item onClick={() => run(skill, "edit")}>
                    <Pencil size={16} aria-hidden />
                    编辑技能
                  </Menu.Item>
                  <Menu.Item onClick={() => run(skill, "enabled")}>
                    <Power size={16} aria-hidden />
                    {skill.enabled ? "停用技能" : "启用技能"}
                  </Menu.Item>
                  <Menu.Item onClick={() => run(skill, "autoTrigger")}>
                    <Zap size={16} aria-hidden />
                    {skill.autoTrigger ? "关闭自动匹配" : "允许自动匹配"}
                  </Menu.Item>
                  <Menu.Item
                    className={styles.danger}
                    onClick={() => run(skill, "delete")}
                  >
                    <Trash2 size={16} aria-hidden />
                    删除技能
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          )
        }
      </Menu.Root>
    </>
  );
}

function SkillLoading() {
  return (
    <div className={styles.grid} role="status" aria-label="正在加载技能">
      {Array.from({ length: 6 }, (_, index) => (
        <div key={index} className={styles.row} aria-hidden>
          <span className={styles.icon} />
          <span className={styles.skeleton} />
          <span className={styles.manage} />
        </div>
      ))}
    </div>
  );
}

export function SkillDirectory(props: SkillDirectoryProps) {
  const {
    state,
    disabled,
    onSearch,
    onSelect,
    onAction,
    renderCaption,
    importSlot,
    notice,
    scrollRef,
    localSkills,
    pluginVisit = 0,
    pluginReturn,
    plugins,
    mcp,
  } = props;
  const { skills, loading, loadingMore, hasMore, error, retry } = state;
  const apps = plugins?.apps;
  const local = useExtensionSlots()?.directory;
  const backendPlugins = useExtensionSlots()?.backendPlugins;
  const { session } = useSession();
  const [showBackends, setShowBackends] = useState(false);
  const [tab, setTab] = useState<Category>("plugins");
  const [showLocal, setShowLocal] = useState(false);
  const lastVisit = useRef(0);

  const active: Category = mcp?.active
    ? "mcp"
    : tab === "apps" && (apps || local)
      ? "apps"
      : tab === "plugins" && (plugins || backendPlugins)
        ? "plugins"
        : "skills";

  const backendsActive =
    active === "plugins" &&
    !!backendPlugins &&
    session.user?.id !== undefined &&
    (showBackends || !plugins);
  const [localSearch, setLocalSearch] = useState("");
  const [deviceSkills, setDeviceSkills] = useState(false);
  const onDevice =
    active === "skills" && !!localSkills?.available && deviceSkills;
  const personalCount = loading || error ? undefined : skills.length;
  const deviceCount =
    !localSkills?.available || localSkills.loading || localSkills.error
      ? undefined
      : localSkills.skills.length;
  const lastArrival = useRef<{ section: "apps" | "plugins" } | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    if (!plugins) return;
    const arrival = plugins.arrival;
    const returning = pluginVisit > lastVisit.current;
    if (!returning && (!arrival || arrival === lastArrival.current)) return;
    lastVisit.current = pluginVisit;
    lastArrival.current = arrival;
    setTab(
      returning
        ? (pluginReturn?.current ?? "plugins")
        : (arrival?.section ?? "plugins"),
    );
    setShowLocal(false);
    if (mcp?.active) mcp.onChange(false);
  }, [plugins, pluginVisit, pluginReturn, mcp, setTab, setShowLocal]);
  function choose(
    next: Category,
    query?: string,
    source?: CatalogEntry["skillSource"],
  ): void {
    if (disabled) return;
    setShowLocal(false);
    if (next === "mcp") {
      mcp?.onChange(true);
      if (query !== undefined) mcp?.onSearch?.(query);
      return;
    }
    if (mcp?.active) mcp.onChange(false);
    setTab(next);
    if (next === "skills" && source === "device") {
      if (localSkills?.available) {
        setDeviceSkills(true);
        setLocalSearch(query ?? "");
      }
      return;
    }
    if (query === undefined) return;
    if (next === "plugins") { setShowBackends(false); plugins?.onSearch(query); }
    else if (next === "apps") apps?.onSearch(query);
    else {
      setDeviceSkills(false);
      onSearch(query);
    }
  }
  const selected =
    active === "plugins" ? plugins : active === "apps" ? apps : undefined;
  const changeSearch = (value: string): void => {
    setShowLocal(false);
    if (onDevice) setLocalSearch(value);
    else (selected?.onSearch ?? onSearch)(value);
  };
  const localActive = active === "apps" && !!local && (!apps || showLocal);

  const groups: Group[] = [
    {
      id: "plugins",
      count: plugins?.count,
      entries: plugins?.entries,
      disabled: !plugins && !backendPlugins,
    },
    {
      id: "apps",
      count: apps?.count,
      entries: apps?.entries,
      disabled: !apps && !local,
    },
    {
      id: "mcp",
      count: mcp?.count,
      entries: mcp?.entries,
      disabled: !mcp,
    },
    {
      id: "skills",
      deviceAvailable: !!localSkills?.available,
      count: !localSkills?.available
        ? personalCount
        : personalCount !== undefined && deviceCount !== undefined
          ? personalCount + deviceCount
          : undefined,
      more: hasMore || !!localSkills?.truncated,
      entries: [
        ...skills.map((item) => ({
          id: item.id,
          name: item.name,
          detail: item.description || item.slug,
          skillSource: localSkills?.available
            ? ("personal" as const)
            : undefined,
        })),
        ...(localSkills?.available
          ? localSkills.skills.map((item) => ({
              id: `device:${item.id}`,
              name: item.name,
              detail: [item.slug, item.description, ...item.sources].join(
                " · ",
              ),
              skillSource: "device" as const,
            }))
          : []),
      ],
    },
  ];

  const searching = !!state.search.trim();
  const empty = !skills.length && !loading && !error && !hasMore;

  return (
    <>
      {renderCaption?.(null)}
      <main
        ref={scrollRef}
        aria-label="扩展中心"
        className={styles.directory}
        tabIndex={-1}
      >
        <div className={styles.content}>
          <Tabs.Root
            value={active}
            onValueChange={(value) => {
              if (
                value === "plugins" ||
                value === "apps" ||
                value === "mcp" ||
                value === "skills"
              ) {
                choose(value);
              }
            }}
          >
            <DirectoryHeader
              active={active}
              groups={groups}
              disabled={disabled}
              actions={
                onDevice && localSkills ? (
                  <LocalSkillRefresh
                    catalog={localSkills}
                    disabled={disabled}
                  />
                ) : localActive || backendsActive ? null : active === "mcp" ? (
                  mcp?.actions
                ) : active === "skills" ? (
                  (importSlot ?? (
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={(event) => onSelect(null, event.currentTarget)}
                    >
                      新建技能
                    </button>
                  ))
                ) : (
                  selected?.actions
                )
              }
              search={
                onDevice ? localSearch : (selected?.search ?? state.search)
              }
              searchLabel={onDevice ? "搜索本机技能" : undefined}
              onSearch={changeSearch}
              toolbar={
                localActive || backendsActive ? (
                  <span />
                ) : active === "mcp" ? (
                  mcp?.toolbar
                ) : undefined
              }
              choose={choose}
            />
            <Tabs.Panel value="plugins" className={styles.panel}>
              {backendPlugins && session.user?.id !== undefined && (
                <div className={styles.localTabs}>
                  <button
                    type="button"
                    aria-pressed={!showBackends}
                    onClick={() => setShowBackends(false)}
                  >
                    插件包
                  </button>
                  <button
                    type="button"
                    aria-pressed={showBackends}
                    onClick={() => setShowBackends(true)}
                  >
                    本机后端
                  </button>
                </div>
              )}
              {backendsActive && session.user
                ? backendPlugins(session.user.id)
                : plugins?.content}
            </Tabs.Panel>
            <Tabs.Panel value="apps" className={styles.panel}>
              {local && apps && (
                <div className={styles.localTabs}>
                  <button
                    type="button"
                    aria-pressed={!showLocal}
                    onClick={() => setShowLocal(false)}
                  >
                    网站与应用包
                  </button>
                  <button
                    type="button"
                    aria-pressed={showLocal}
                    onClick={() => setShowLocal(true)}
                  >
                    本机应用
                  </button>
                </div>
              )}
              {localActive ? local : apps?.content}
            </Tabs.Panel>
            <Tabs.Panel value="mcp" className={styles.panel}>
              {mcp?.content}
            </Tabs.Panel>
            <Tabs.Panel value="skills" className={styles.panel}>
              {localSkills?.available && (
                <div
                  className={styles.localTabs}
                  role="group"
                  aria-label="技能来源"
                >
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={!onDevice}
                    onClick={() => setDeviceSkills(false)}
                  >
                    个人技能
                    {personalCount !== undefined && (
                      <span aria-hidden="true">
                        {personalCount}
                        {hasMore ? "+" : ""}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    aria-pressed={onDevice}
                    onClick={() => setDeviceSkills(true)}
                  >
                    本机技能
                    {deviceCount !== undefined && (
                      <span aria-hidden="true">
                        {deviceCount}
                        {localSkills.truncated ? "+" : ""}
                      </span>
                    )}
                  </button>
                </div>
              )}
              {onDevice && localSkills ? (
                <LocalSkillDirectory
                  search={localSearch}
                  catalog={localSkills}
                  disabled={disabled}
                  clear={() => setLocalSearch("")}
                />
              ) : (
                <>
                  {notice}
                  <h2>
                    我的技能
                    {(skills.length > 0 || empty) && (
                      <span>
                        {hasMore ? `已加载 ${skills.length}` : skills.length}
                      </span>
                    )}
                  </h2>
                  {skills.length > 0 ? (
                    <SkillEntries
                      state={state}
                      disabled={disabled}
                      onSelect={onSelect}
                      onAction={onAction}
                    />
                  ) : loading ? (
                    <SkillLoading />
                  ) : empty ? (
                    <div className={styles.empty} role="status">
                      {searching ? (
                        <SearchX size={32} aria-hidden />
                      ) : (
                        <Layers size={32} aria-hidden />
                      )}
                      <strong>
                        {searching ? "未找到匹配的技能" : "还没有技能"}
                      </strong>
                      {searching ? (
                        <button
                          type="button"
                          disabled={disabled}
                          onClick={() => changeSearch("")}
                        >
                          清空搜索条件
                        </button>
                      ) : (
                        <p>点击「新建技能」，保存常用的 Markdown 指令。</p>
                      )}
                    </div>
                  ) : null}
                  {error ? (
                    <div className={styles.status} role="alert">
                      <p className={styles.danger}>{error}</p>
                      {retry && (
                        <button
                          type="button"
                          onClick={retry}
                          disabled={disabled}
                        >
                          重试
                        </button>
                      )}
                    </div>
                  ) : (
                    hasMore && (
                      <div className={styles.status}>
                        <button
                          type="button"
                          onClick={state.more}
                          disabled={disabled || loadingMore}
                        >
                          {loadingMore ? "正在加载…" : "加载更多"}
                        </button>
                      </div>
                    )
                  )}
                </>
              )}
            </Tabs.Panel>
          </Tabs.Root>
        </div>
      </main>
    </>
  );
}
