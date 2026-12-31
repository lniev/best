import { useEffect, useMemo, useRef, useState } from "react";
import {
  Folder,
  ListFilter,
  FolderOpen,
  SearchX,
  LayoutGrid,
  LayoutList,
  Pencil,
  Plus,
  Star,
} from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import { sourceAccept } from "../../../_components/tools/source-kind";
import {
  ManagementFilters,
  ManagementNotice,
  ManagementPage,
  ManagementRow,
  ManagementSelect,
} from "../../../_components/management";
import type { CloudAttachment } from "@best/contracts";
import styles from "./space.module.css";
import { ResourceHeader } from "./resource-header";
import {
  categoryLabels,
  matchesRule,
  sources,
  type Category,
  type ProjectSource,
  type Resource,
  type Source,
} from "./model";
import { useCatalog } from "./catalog";
import { ResourceCards } from "./preview";
import { ResourceDetail } from "./detail";
import { SpaceEditor, type Editor } from "./editor";
import { readAttachment } from "../cloud-context/attachments";

export type Props = {
  userId: string;
  projects?: ProjectSource;
  desktop: boolean;
  compact: boolean;
  toggleSidebar(): void;
  close(): void;
  openLibrary(): void;
  attach?(files: CloudAttachment[]): void;
};

type Tab = "rec" | "all" | "spaces" | Category;

const categories: { value: Tab; label: string }[] = [
  { value: "rec", label: "推荐" },
  { value: "all", label: "全部" },
  { value: "spaces", label: "分组" },
  ...Object.entries(categoryLabels).map(([key, label]) => ({
    value: key as Category,
    label,
  })),
];

export function ResourceSpace(props: Props) {
  const store = useCatalog(props.userId, props.projects);
  const { items, catalog, change } = store;
  useEffect(() => {
    if (props.desktop || store.native || !/^[1-9]\d*$/.test(props.userId))
      return;
    try {
      localStorage.removeItem("best:resource-catalog:" + props.userId);
    } catch {}
    try {
      indexedDB.deleteDatabase("best:resources:" + props.userId);
    } catch {}
  }, [props.desktop, props.userId, store.native]);
  const [tab, setTab] = useState<Tab>("rec");
  const [filterOpen, setFilterOpen] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const directory = useRef<HTMLElement>(null);
  const lastOpened = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState("");
  const [loc, setLoc] = useState<"" | Source>("");
  const [grid, setGrid] = useState<boolean | null>(null);
  const [fileErrors, setFileErrors] = useState<
    { name: string; message: string }[]
  >([]);
  const mounted = useRef(true);
  const [fav, setFav] = useState(false);
  const [ruleId, setRuleId] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [typeFilter, setTypeFilter] = useState<"" | Category>("");
  const [detailId, setDetailId] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const space = catalog.spaces.find((s) => s.id === spaceId);
  const rule = catalog.rules.find((r) => r.id === ruleId) ?? null;
  const detail = items.find((i) => i.id === detailId) ?? null;
  const selectTab = (next: Tab, groupId = "") => {
    setTab(next);
    setSpaceId(groupId);
    setTypeFilter("");
    setGrid(null);
    if (tab === "spaces" || next === "spaces") {
      setQuery("");
      setRuleId("");
      setLoc("");
      setFav(false);
    }
  };
  const isGrid = grid ?? (tab !== "rec" && tab !== "all");
  const visible = useMemo(() => {
    let list = space ? items.filter((i) => space.ids.includes(i.id)) : items;
    if (rule) list = list.filter((i) => matchesRule(i, rule));
    if (typeFilter) list = list.filter((i) => i.type === typeFilter);
    if (loc) list = list.filter((i) => i.source === loc);
    if (fav) list = list.filter((i) => catalog.stars.includes(i.id));
    const q = query.trim().toLowerCase();
    if (q)
      list = list.filter((i) => (i.name + i.path).toLowerCase().includes(q));
    return list;
  }, [items, space, rule, typeFilter, loc, fav, query, catalog.stars]);
  const open = (id: string) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && directory.current?.contains(active))
      lastOpened.current = active;
    change((c) => ({
      ...c,
      recent: [id, ...c.recent.filter((r) => r !== id)].slice(0, 12),
    }));
    setDetailId(id);
  };
  const back = () => {
    setDetailId("");
    requestAnimationFrame(() => {
      if (!mounted.current || document.activeElement !== document.body) return;
      const trigger = lastOpened.current;
      if (trigger?.isConnected) trigger.focus({ preventScroll: true });
      else directory.current?.focus({ preventScroll: true });
    });
  };
  const star = (id: string) =>
    change((c) => ({
      ...c,
      stars: c.stars.includes(id)
        ? c.stars.filter((x) => x !== id)
        : [...c.stars, id],
    }));
  const onFiles = async (files: FileList | null) => {
    if (!files) return;
    const list = Array.from(files);
    if (fileRef.current) fileRef.current.value = "";
    for (const file of list) {
      try {
        const value = await readAttachment(file, true);
        if (!mounted.current) return;
        const id = await store.addLocal(value, false);
        if (space)
          change((c) => ({
            ...c,
            spaces: c.spaces.map((s) =>
              s.id === space.id ? { ...s, ids: [...s.ids, id] } : s,
            ),
          }));
      } catch (err) {
        if (!mounted.current) return;
        setFileErrors((list) => [
          ...list,
          {
            name: file.name,
            message: err instanceof Error ? err.message : String(err),
          },
        ]);
      }
    }
  };
  const onCreate = (v: string) => {
    if (v === "page") setEditor({ kind: "page", name: "", body: "" });
    else if (v === "space") setEditor({ kind: "space" });
    else if (v === "rule") setEditor({ kind: "rule" });
    else if (v === "import") fileRef.current?.click();
    else if (v === "library") props.openLibrary();
  };
  const saved = (kind: "space" | "rule" | "page", id: string) => {
    setEditor(null);
    if (kind === "space") {
      setSpaceId(id);
      setTab("spaces");
      setRuleId("");
      setTypeFilter("");
      setDetailId("");
      setQuery("");
      setLoc("");
      setFav(false);
    } else if (kind === "rule") {
      setRuleId(id);
      setTab("all");
      setSpaceId("");
      setTypeFilter("");
      setDetailId("");
      setQuery("");
      setLoc("");
      setFav(false);
    } else {
      if (editor?.kind === "page" && editor.id === undefined && space)
        change((c) => ({
          ...c,
          spaces: c.spaces.map((s) =>
            s.id === space.id ? { ...s, ids: [...s.ids, id] } : s,
          ),
        }));
      open(id);
    }
  };
  const cards = (list: Resource[], rows: boolean) => (
    <ResourceCards
      items={list}
      rows={rows}
      open={open}
      star={star}
      stars={catalog.stars}
    />
  );
  const latest = [...visible].sort((a, b) => b.updated - a.updated);
  const recents = catalog.recent
    .map((id) => visible.find((i) => i.id === id))
    .filter((i): i is Resource => Boolean(i))
    .filter((i, idx, arr) => arr.findIndex((x) => x.id === i.id) === idx)
    .slice(0, 3);
  const groups = catalog.spaces.filter((s) =>
    s.name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const knownIds = useMemo(
    () => new Set(items.map((item) => item.id)),
    [items],
  );
  const groupList = tab === "spaces" && !space;
  const filtering = !!(loc || rule || typeFilter || fav || query.trim());
  function clearFilters() {
    setQuery("");
    setLoc("");
    setRuleId("");
    setTypeFilter("");
    setFav(false);
  }
  function editRule(current: boolean) {
    setFilterOpen(false);
    filterButton.current?.focus({ preventScroll: true });
    setEditor(current && rule ? { kind: "rule", rule } : { kind: "rule" });
  }
  const shown =
    tab === "rec" || tab === "all" || tab === "spaces"
      ? visible
      : visible.filter((i) => i.type === tab);
  return (
    <div className={styles.space} data-desktop={props.desktop || undefined}>
      <ResourceHeader
        compact={props.compact}
        desktop={props.desktop}
        toggleSidebar={props.toggleSidebar}
        close={props.close}
        query={query}
        setQuery={setQuery}
        showSearch={!detail}
        reload={store.reload}
        loading={store.loading}
        native={store.native}
        ready={store.ready}
        reveal={store.reveal}
        onCreate={onCreate}
      />
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        accept={`.csv,.tsv,.md,.txt,.markdown,${sourceAccept},image/png,image/jpeg,image/webp`}
        onChange={(e) => void onFiles(e.target.files)}
      />
      {store.error && (
        <div className={styles.warning}>
          <ManagementNotice
            tone="warning"
            actions={
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={store.loading}
                onClick={store.reload}
              >
                重试
              </Button>
            }
          >
            {store.error}
          </ManagementNotice>
        </div>
      )}
      <ManagementPage
        ref={directory}
        aria-label="资料目录"
        tabIndex={-1}
        hidden={!!detail}
        contentClassName={styles.content}
      >
        {store.ready && (
          <div className={styles.location}>
            {store.native ? (
              <>
                <span title={store.root}>资料目录 {store.root} · 自动发现</span>
                {store.migrationCount > 0 && (
                  <span>已迁移 {store.migrationCount} 项</span>
                )}
              </>
            ) : (
              <span>资料保存在云端，可在其他设备访问</span>
            )}
          </div>
        )}
        {store.partial && (
          <ManagementNotice tone="warning">
            部分扫描未完成，结果可能不完整
          </ManagementNotice>
        )}
        {store.loading && !store.error && (
          <ManagementNotice tone="progress">
            {store.native
              ? store.ready
                ? "正在刷新资料…"
                : "本机迁移中…"
              : "正在加载云端资料…"}
          </ManagementNotice>
        )}
        {fileErrors.length > 0 && (
          <ManagementNotice
            tone="danger"
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setFileErrors([])}
              >
                清除记录
              </Button>
            }
          >
            <p>
              {store.native
                ? "部分文件读取失败。导入的文件仅保存在本设备。"
                : "部分文件上传失败，请稍后重试。"}
            </p>
            {fileErrors.map(({ name, message }, index) => (
              <p key={index}>
                <bdi>{name}</bdi> · {message}
              </p>
            ))}
          </ManagementNotice>
        )}
        {store.ready && (
          <>
            <div className={styles.toolbar}>
              <div className={styles.categories}>
                <ManagementFilters
                  label="资料范围"
                  options={categories.slice(0, 3)}
                  value={tab}
                  onChange={(next) => selectTab(next)}
                />
                <div className={styles.wideTypes}>
                  <ManagementFilters
                    label="资料类型"
                    options={categories.slice(3)}
                    value={tab}
                    onChange={(next) => selectTab(next)}
                  />
                </div>
                <ManagementSelect
                  className={styles.typePicker}
                  aria-label="资料类型"
                  value={tab in categoryLabels ? tab : ""}
                  onChange={(event) =>
                    selectTab(event.target.value as Category)
                  }
                >
                  <option value="" disabled>
                    更多类型
                  </option>
                  {categories.slice(3).map((option) => (
                    <option value={option.value} key={option.value}>
                      {option.label}
                    </option>
                  ))}
                </ManagementSelect>
              </div>
              {!groupList && (
                <div className={styles.tools}>
                  <Popover.Root open={filterOpen} onOpenChange={setFilterOpen}>
                    <Popover.Trigger
                      ref={filterButton}
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          aria-pressed={!!(loc || rule)}
                        />
                      }
                    >
                      <ListFilter aria-hidden />
                      筛选
                    </Popover.Trigger>
                    <Popover.Content
                      aria-label="资料筛选"
                      className={styles.filterPopup}
                      positioner={{ align: "end" }}
                      finalFocus={() => !document.querySelector("dialog[open]")}
                    >
                      {store.native && (
                        <label>
                          位置
                          <ManagementSelect
                            aria-label="位置"
                            value={loc}
                            onChange={(e) =>
                              setLoc(e.target.value as "" | Source)
                            }
                          >
                            <option value="">全部位置</option>
                            {Object.entries(sources).map(([key, label]) => (
                              <option key={key} value={key}>
                                {label}
                              </option>
                            ))}
                          </ManagementSelect>
                        </label>
                      )}
                      <label>
                        智能分类
                        <ManagementSelect
                          aria-label="智能分类"
                          value={rule ? ruleId : ""}
                          onChange={(e) => setRuleId(e.target.value)}
                        >
                          <option value="">全部资料</option>
                          {catalog.rules.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </ManagementSelect>
                      </label>
                      <div className={styles.tools}>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => editRule(false)}
                        >
                          <Plus aria-hidden />
                          新建智能分类
                        </Button>
                        {rule && (
                          <IconButton
                            type="button"
                            aria-label="编辑智能分类"
                            title="编辑智能分类"
                            onClick={() => editRule(true)}
                          >
                            <Pencil aria-hidden />
                          </IconButton>
                        )}
                      </div>
                    </Popover.Content>
                  </Popover.Root>
                  <IconButton
                    type="button"
                    title="我的收藏"
                    aria-label="我的收藏"
                    aria-pressed={fav}
                    onClick={() => setFav(!fav)}
                  >
                    <Star aria-hidden fill={fav ? "currentColor" : "none"} />
                  </IconButton>
                  <IconButton
                    type="button"
                    title={isGrid ? "切换列表" : "切换网格"}
                    aria-label={isGrid ? "切换列表" : "切换网格"}
                    onClick={() => setGrid(!isGrid)}
                  >
                    {isGrid ? (
                      <LayoutList aria-hidden />
                    ) : (
                      <LayoutGrid aria-hidden />
                    )}
                  </IconButton>
                </div>
              )}
            </div>
            {(loc || rule || fav) && (
              <div className={styles.applied}>
                <span>
                  {[loc && sources[loc], rule?.name, fav && "我的收藏"]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="link"
                  onClick={clearFilters}
                >
                  清除筛选
                </Button>
              </div>
            )}
            {space && (
              <div className={styles.spaceBar}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => selectTab("spaces")}
                >
                  返回分组列表
                </Button>
                <h2>{space.name}</h2>
                <ManagementSelect
                  aria-label="组内类型"
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter(e.target.value as "" | Category)
                  }
                >
                  <option value="">全部类型</option>
                  {Object.entries(categoryLabels).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </ManagementSelect>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setEditor({ kind: "space", space })}
                >
                  分组管理
                </Button>
              </div>
            )}
            {groupList ? (
              <>
                <div className={styles.spaceBar}>
                  <h2>我的分组</h2>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => setEditor({ kind: "space" })}
                  >
                    <Plus aria-hidden />
                    新建分组
                  </Button>
                </div>
                {!groups.length && (
                  <ManagementNotice>
                    {query.trim()
                      ? "没有匹配的分组"
                      : "暂无分组，可新建分组来整理资料。"}
                  </ManagementNotice>
                )}
                {groups.map((group) => (
                  <ManagementRow
                    key={group.id}
                    title={group.name}
                    icon={<Folder aria-hidden />}
                    description={
                      group.ids.filter((id) => knownIds.has(id)).length + " 项"
                    }
                    trigger={{
                      "aria-label": group.name,
                      onClick: () => selectTab("spaces", group.id),
                    }}
                    actions={
                      <IconButton
                        type="button"
                        title="编辑分组"
                        aria-label={"编辑分组 " + group.name}
                        onClick={() =>
                          setEditor({ kind: "space", space: group })
                        }
                      >
                        <Pencil aria-hidden />
                      </IconButton>
                    }
                  />
                ))}
              </>
            ) : !shown.length ? (
              <div className={styles.empty}>
                {filtering || (items.length > 0 && !space) ? (
                  <>
                    <SearchX aria-hidden />
                    <p role="status">没有匹配的资料</p>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        clearFilters();
                        selectTab("all");
                      }}
                    >
                      查看全部资料
                    </Button>
                  </>
                ) : space ? (
                  <p role="status">
                    分组内暂无资料，可打开分组管理添加已有文件。
                  </p>
                ) : (
                  <>
                    <FolderOpen aria-hidden />
                    <p role="status">
                      {store.native
                        ? "暂无资料，开始创建或导入"
                        : "暂无云端资料，开始创建或上传"}
                    </p>
                    <div className={styles.tools}>
                      <Button type="button" onClick={() => onCreate("page")}>
                        新建页面
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => onCreate("import")}
                      >
                        {store.native ? "导入本机文件" : "上传到云端"}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : tab === "rec" ? (
              <>
                <h2 className={styles.sectionTitle}>继续浏览</h2>
                {cards(
                  Array.from(new Set([...recents, ...latest])).slice(0, 3),
                  false,
                )}
                <h2 className={styles.sectionTitle}>最近更新</h2>
                {cards(latest, !isGrid)}
                {!fav &&
                  visible.some((item) => catalog.stars.includes(item.id)) && (
                    <>
                      <h2 className={styles.sectionTitle}>我的收藏</h2>
                      {cards(
                        visible.filter((item) =>
                          catalog.stars.includes(item.id),
                        ),
                        false,
                      )}
                    </>
                  )}
              </>
            ) : (
              cards(shown, !isGrid)
            )}
          </>
        )}
      </ManagementPage>
      {detail && (
        <ResourceDetail
          key={detail.id}
          item={detail}
          items={items}
          store={store}
          back={back}
          attach={props.attach}
          organize={() => setEditor({ kind: "organize", item: detail })}
          edit={(name, body, id) =>
            setEditor({
              kind: "page",
              id,
              name,
              body,
              version: id === detail.id ? detail.version : undefined,
              fromChat: !id,
            })
          }
        />
      )}
      {editor && (
        <SpaceEditor
          key="editor"
          editor={editor}
          items={items}
          store={store}
          close={() => setEditor(null)}
          saved={saved}
        />
      )}
    </div>
  );
}
