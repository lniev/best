import { useEffect, useMemo, useRef, useState } from "react";
import {
  Folder,
  LayoutGrid,
  LayoutList,
  Pencil,
  Plus,
  Star,
} from "lucide-react";
import type { CloudAttachment } from "@best/contracts";
import styles from "./space.module.css";
import { ResourceHeader } from "./resource-header";
import {
  categoryLabels,
  matchesRule,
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
    change((c) => ({
      ...c,
      recent: [id, ...c.recent.filter((r) => r !== id)].slice(0, 12),
    }));
    setDetailId(id);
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
  const tabs: { key: Tab; label: string }[] = [
    { key: "rec", label: "推荐" },
    { key: "all", label: "全部" },
    ...Object.entries(categoryLabels).map(([key, label]) => ({
      key: key as Category,
      label,
    })),
  ];
  const shown =
    tab === "rec" || tab === "all" || tab === "spaces"
      ? visible
      : visible.filter((i) => i.type === tab);
  const empty = shown.length === 0 && tab !== "spaces";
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
      {!detail && (
        <div
          style={{ fontSize: 12, color: "var(--label)", padding: "6px 16px" }}
        >
          {!store.ready ? (
            store.error ? null : store.native ? (
              "本机迁移中…"
            ) : (
              "正在加载云端资料"
            )
          ) : store.native ? (
            <>
              <div style={{ overflowWrap: "anywhere" }}>
                资料目录 {store.root} · 自动发现
              </div>
              {store.migrationCount > 0 && (
                <div>已迁移 {store.migrationCount} 项</div>
              )}
              {store.partial && <div>部分扫描未完成，结果可能不完整</div>}
            </>
          ) : (
            <div>资料保存在云端，可在其他设备访问</div>
          )}
        </div>
      )}
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        accept=".csv,.tsv,.html,.htm,.md,.txt,.markdown,.json,image/png,image/jpeg,image/webp"
        onChange={(e) => void onFiles(e.target.files)}
      />
      {!detail && (
        <nav className={styles.tabs}>
          {tabs.map((t) => (
            <button
              key={t.key}
              className={tab === t.key ? styles.active : ""}
              aria-pressed={tab === t.key}
              onClick={() => selectTab(t.key)}
            >
              {t.label}
            </button>
          ))}
        </nav>
      )}
      {!detail && (
        <div className={styles.toolbar} inert={!store.ready}>
          <button
            type="button"
            className={styles.groupTrigger}
            aria-pressed={tab === "spaces"}
            onClick={() => selectTab(tab === "spaces" ? "all" : "spaces")}
          >
            <Folder size={16} />
            <span>分组</span>
          </button>
          {!(tab === "spaces" && !space) && (
            <>
              {store.native && (
                <select
                  aria-label="位置"
                  value={loc}
                  onChange={(e) => setLoc(e.target.value as "" | Source)}
                >
                  <option value="">全部位置</option>
                  <option value="cloud">云端</option>
                  <option value="local">本机</option>
                  <option value="project">项目</option>
                </select>
              )}
              <button
                title={isGrid ? "切换列表" : "切换网格"}
                onClick={() => setGrid(!isGrid)}
              >
                {isGrid ? <LayoutList size={16} /> : <LayoutGrid size={16} />}
              </button>
              <button
                title="我的收藏"
                className={fav ? styles.active : ""}
                aria-pressed={fav}
                onClick={() => setFav((f) => !f)}
              >
                <Star size={16} />
              </button>
              <select
                aria-label="智能分类"
                value={rule ? ruleId : ""}
                onChange={(e) => setRuleId(e.target.value)}
              >
                <option value="">智能分类</option>
                {catalog.rules.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
              <button
                title="新建智能分类"
                onClick={() => setEditor({ kind: "rule" })}
              >
                <Plus size={16} />
              </button>
              {rule && (
                <button
                  title="编辑智能分类"
                  onClick={() => setEditor({ kind: "rule", rule })}
                >
                  <Pencil size={16} />
                </button>
              )}
            </>
          )}
        </div>
      )}
      {store.error && (
        <div className={styles.warn} role="status">
          {store.error}
        </div>
      )}
      {store.ready && store.loading && !store.error && (
        <div className={styles.warn} role="status">
          {store.native ? "加载中…" : "正在加载云端资料…"}
        </div>
      )}
      {fileErrors.length > 0 && (
        <div className={styles.warn} role="status">
          <p>
            {store.native
              ? "以下文件读取失败。导入的文件仅保存在本设备，不会同步到其他设备："
              : "以下文件上传失败，请稍后重试："}
          </p>
          {fileErrors.map((f) => (
            <p key={f.name}>
              {f.name}：{f.message}
            </p>
          ))}
          <button onClick={() => setFileErrors([])}>清除记录</button>
        </div>
      )}
      <div className={styles.main} inert={!store.ready}>
        {detail ? (
          <ResourceDetail
            key={detail.id}
            item={detail}
            items={items}
            store={store}
            back={() => setDetailId("")}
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
        ) : tab === "spaces" ? (
          space ? (
            <>
              <div className={styles.spaceBar}>
                <strong>{space.name}</strong>
                <select
                  value={typeFilter}
                  onChange={(e) =>
                    setTypeFilter(e.target.value as "" | Category)
                  }
                >
                  <option value="">全部类型</option>
                  {Object.entries(categoryLabels).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
                <button onClick={() => setEditor({ kind: "space", space })}>
                  分组管理
                </button>
                <button
                  onClick={() => selectTab("spaces")}
                >
                  返回分组列表
                </button>
              </div>
              {visible.length === 0 ? (
                <div className={styles.empty}>
                  分组内暂无资料，可打开分组管理添加已有文件
                </div>
              ) : (
                cards(visible, !isGrid)
              )}
            </>
          ) : (
            <div className={styles.spaces}>
              {catalog.spaces
                .filter((s) => {
                  const q = query.trim().toLowerCase();
                  return !q || s.name.toLowerCase().includes(q);
                })
                .map((s) => {
                  const count = s.ids.filter((id) =>
                    items.some((i) => i.id === id),
                  ).length;
                  return (
                    <div key={s.id} className={styles.spaceCard}>
                      <button
                        className={styles.spaceName}
                        onClick={() => selectTab("spaces", s.id)}
                      >
                        {s.name}
                      </button>
                      <span>{count} 项</span>
                      <button
                        title="编辑分组"
                        onClick={() => setEditor({ kind: "space", space: s })}
                      >
                        <Pencil size={16} />
                      </button>
                    </div>
                  );
                })}
              <button
                className={styles.spaceCard}
                onClick={() => setEditor({ kind: "space" })}
              >
                <Plus size={16} /> 新建分组
              </button>
            </div>
          )
        ) : empty ? (
          <div className={styles.empty}>
            {items.length === 0 ? (
              <>
                <p>
                  {store.native
                    ? "暂无资料，开始创建或导入"
                    : "暂无云端资料，开始创建或上传"}
                </p>
                <button
                  onClick={() =>
                    setEditor({ kind: "page", name: "", body: "" })
                  }
                >
                  新建页面
                </button>
                <button onClick={() => fileRef.current?.click()}>
                  {store.native ? "导入本机文件" : "上传到云端"}
                </button>
              </>
            ) : (
              <p>没有匹配的资料</p>
            )}
          </div>
        ) : tab === "rec" ? (
          <div className={styles.rec}>
            <h3>继续浏览</h3>
            {cards(
              (recents.length >= 3
                ? recents
                : Array.from(new Set([...recents, ...latest]))
              ).slice(0, 3),
              false,
            )}
            <h3>最近更新</h3>
            {cards(latest, !isGrid)}
            {catalog.stars.length > 0 && !fav && (
              <>
                <h3>我的收藏</h3>
                {cards(
                  visible.filter((i) => catalog.stars.includes(i.id)),
                  false,
                )}
              </>
            )}
          </div>
        ) : tab === "all" ? (
          cards(visible, !isGrid)
        ) : (
          cards(shown, !isGrid)
        )}
      </div>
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
