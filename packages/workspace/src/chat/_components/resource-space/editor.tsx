import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { X } from "lucide-react";
import { cloudAttachmentSchema } from "@best/contracts";
import type { Resource, Rule, Space } from "./model";
import { categoryLabels, matchesRule, sources } from "./model";
import type { useCatalog } from "./catalog";
import styles from "./space.module.css";

export type Editor =
  | {
      kind: "page";
      id?: string;
      name: string;
      body: string;
      version?: string;
      fromChat?: boolean;
    }
  | { kind: "space"; space?: Space }
  | { kind: "rule"; rule?: Rule }
  | { kind: "organize"; item: Resource };

type Store = ReturnType<typeof useCatalog>;

export function SpaceEditor({
  editor,
  items,
  store,
  close,
  saved,
}: {
  editor: Editor;
  items: Resource[];
  store: Store;
  close: () => void;
  saved: (kind: "space" | "rule" | "page", id: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    d?.querySelector<HTMLInputElement>("form input")?.focus({
      preventScroll: true,
    });
    return () => d?.close();
  }, []);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const space = editor.kind === "space" ? editor.space : undefined;
  const rule = editor.kind === "rule" ? editor.rule : undefined;
  const item = editor.kind === "organize" ? editor.item : undefined;
  const [name, setName] = useState(space?.name ?? "");
  const [picked, setPicked] = useState<Set<string>>(
    () => new Set(space?.ids ?? []),
  );
  const [rname, setRname] = useState(rule?.name ?? "");
  const [keywords, setKeywords] = useState(rule?.keywords ?? "");
  const [rtype, setRtype] = useState<Rule["type"]>(rule?.type ?? "");
  const [rsource, setRsource] = useState<Rule["source"]>(rule?.source ?? "");
  const [title, setTitle] = useState(editor.kind === "page" ? editor.name : "");
  const [body, setBody] = useState(editor.kind === "page" ? editor.body : "");
  const [pickedSpaces, setPickedSpaces] = useState<Set<string>>(() =>
    item
      ? new Set(
          store.catalog.spaces
            .filter((s) => s.ids.includes(item.id))
            .map((s) => s.id),
        )
      : new Set(),
  );
  const existing =
    editor.kind === "page" && editor.id
      ? items.find((i) => i.id === editor.id)
      : undefined;
  const preview = useMemo(() => {
    if (editor.kind !== "rule") return [];
    return items.filter((i) =>
      matchesRule(i, {
        id: rule?.id ?? "",
        name: rname,
        keywords,
        type: rtype,
        source: rsource,
      }),
    );
  }, [editor.kind, items, rule?.id, rname, keywords, rtype, rsource]);

  function toggle(id: string, on: boolean) {
    setPicked((p) => {
      const n = new Set(p);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }
  function toggleSpace(id: string, on: boolean) {
    setPickedSpaces((p) => {
      const n = new Set(p);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  }
  function saveOrganize() {
    if (!item) return;
    store.change((c) => ({
      ...c,
      spaces: c.spaces.map((s) =>
        pickedSpaces.has(s.id)
          ? { ...s, ids: s.ids.includes(item.id) ? s.ids : [...s.ids, item.id] }
          : { ...s, ids: s.ids.filter((x) => x !== item.id) },
      ),
    }));
    close();
  }
  function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (editor.kind === "space") saveSpace();
    else if (editor.kind === "rule") saveRule();
    else if (editor.kind === "page") void savePage();
    else if (editor.kind === "organize") saveOrganize();
  }

  function saveSpace() {
    const trimmed = name.trim();
    if (!trimmed) return setError("请输入分组名称");
    if (
      store.catalog.spaces.some(
        (s) => s.name.trim() === trimmed && s.id !== space?.id,
      )
    )
      return setError("分组名称已存在");
    const id = space?.id ?? crypto.randomUUID();
    const known = new Set(items.map((i) => i.id));
    const ids = [
      ...(space?.ids ?? []).filter((x) => !known.has(x)),
      ...items.filter((i) => picked.has(i.id)).map((i) => i.id),
    ];
    store.change((c) =>
      space
        ? {
            ...c,
            spaces: c.spaces.map((s) =>
              s.id === id ? { ...s, name: trimmed, ids } : s,
            ),
          }
        : { ...c, spaces: [...c.spaces, { id, name: trimmed, ids }] },
    );
    saved("space", id);
  }
  function saveRule() {
    const trimmed = rname.trim();
    if (!trimmed) return setError("请输入规则名称");
    if (
      store.catalog.rules.some(
        (r) => r.name.trim() === trimmed && r.id !== rule?.id,
      )
    )
      return setError("规则名称已存在");
    const id = rule?.id ?? crypto.randomUUID();
    const next: Rule = {
      id,
      name: trimmed,
      keywords: keywords.trim(),
      type: rtype,
      source: rsource,
    };
    store.change((c) =>
      rule
        ? { ...c, rules: c.rules.map((r) => (r.id === id ? next : r)) }
        : { ...c, rules: [...c.rules, next] },
    );
    saved("rule", id);
  }
  async function savePage() {
    if (saving) return;
    const t = title.trim();
    if (!t) return setError("请输入页面标题");
    const check = cloudAttachmentSchema.safeParse({
      kind: "text" as const,
      name: `${t}.md`,
      text: body,
    });
    if (!check.success) return setError("页面内容校验失败");
    setSaving(true);
    try {
      const id = await store.addLocal(
        check.data,
        true,
        editor.kind === "page" ? editor.id : undefined,
        editor.kind === "page" ? editor.version : undefined,
        editor.kind === "page" ? editor.fromChat : undefined,
      );
      saved("page", id);
    } catch {
      setError("保存失败，文件可能已被修改，请刷新核对");
    } finally {
      setSaving(false);
    }
  }
  function remove() {
    if (space)
      store.change((c) => ({
        ...c,
        spaces: c.spaces.filter((s) => s.id !== space.id),
      }));
    else if (rule)
      store.change((c) => ({
        ...c,
        rules: c.rules.filter((r) => r.id !== rule.id),
      }));
    close();
  }

  const titles: Record<Editor["kind"], string> = {
    page: existing ? "编辑页面" : "新建页面",
    space: space ? "编辑分组" : "新建分组",
    rule: rule ? "编辑规则" : "新建规则",
    organize: `管理「${item?.name ?? ""}」所在分组`,
  };
  return (
    <dialog
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      className={styles.dialog}
      aria-labelledby={titleId}
    >
      <header className={styles.header}>
        <h2 id={titleId}>{titles[editor.kind]}</h2>
        <button type="button" onClick={close} aria-label="关闭">
          <X size={16} />
        </button>
      </header>
      <form onSubmit={submit} className={styles.form}>
        <div className={styles.body} data-kind={editor.kind}>
          {error && <p className={styles.error}>{error}</p>}
          {editor.kind === "space" && (
            <>
              <label>
                分组名称
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <fieldset>
                <legend>包含内容</legend>
                {items.map((i) => (
                  <label key={i.id} className={styles.item}>
                    <input
                      type="checkbox"
                      checked={picked.has(i.id)}
                      onChange={(e) => toggle(i.id, e.target.checked)}
                    />
                    <span>{i.name}</span>
                    <em>{sources[i.source]}</em>
                  </label>
                ))}
              </fieldset>
            </>
          )}
          {editor.kind === "rule" && (
            <>
              <label>
                规则名称
                <input
                  type="text"
                  value={rname}
                  onChange={(e) => setRname(e.target.value)}
                />
              </label>
              <label>
                关键词
                <input
                  type="text"
                  value={keywords}
                  onChange={(e) => setKeywords(e.target.value)}
                />
                <small>
                  用空格或逗号分隔多个关键词，之后新加入的内容会自动套用此规则。
                </small>
              </label>
              <div className={styles.ruleRow}>
                <label>
                  类型
                  <select
                    value={rtype}
                    onChange={(e) => setRtype(e.target.value as Rule["type"])}
                  >
                    <option value="">全部类型</option>
                    {Object.entries(categoryLabels).map(([k, v]) => (
                      <option key={k} value={k}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                {store.native && (
                  <label>
                    来源
                    <select
                      value={rsource}
                      onChange={(e) =>
                        setRsource(e.target.value as Rule["source"])
                      }
                    >
                      <option value="">全部来源</option>
                      {Object.entries(sources).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <div className={styles.previewBox}>
                <p className={styles.previewCount}>
                  当前匹配 {preview.length} 个文件
                </p>
                <ul className={styles.preview}>
                  {preview.map((i) => (
                    <li key={i.id}>{i.name}</li>
                  ))}
                </ul>
              </div>
            </>
          )}
          {editor.kind === "page" && (
            <>
              <label>
                页面标题
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                />
                <small>不需要填写 .md 后缀</small>
              </label>
              {existing && (
                <p className={styles.note}>
                  {store.native ? "保存会更新本机原页面" : "保存会更新云端页面"}
                </p>
              )}
              {!existing && (
                <p className={styles.note}>
                  {store.native
                    ? store.root
                      ? `将保存到本机目录：${store.root}/${editor.kind === "page" && editor.fromChat ? "Artifacts" : "Notes"}`
                      : "将保存到本机资料目录"
                    : "保存到云端"}
                </p>
              )}
              <label>
                正文
                <textarea
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  rows={8}
                  className={styles.pageBody}
                />
              </label>
            </>
          )}
          {editor.kind === "organize" && (
            <fieldset>
              <legend>所在分组（只修改关联，不会复制内容）</legend>
              {store.catalog.spaces.length === 0 && (
                <p>暂无分组，请先创建分组。</p>
              )}
              {store.catalog.spaces.map((s) => (
                <label key={s.id} className={styles.item}>
                  <input
                    type="checkbox"
                    checked={pickedSpaces.has(s.id)}
                    onChange={(e) => toggleSpace(s.id, e.target.checked)}
                  />
                  <span>{s.name}</span>
                </label>
              ))}
            </fieldset>
          )}
        </div>
        <footer className={styles.footer}>
          {(space || rule) &&
            (confirming ? (
              <button type="button" className={styles.danger} onClick={remove}>
                确认删除
              </button>
            ) : (
              <button
                type="button"
                className={styles.danger}
                onClick={() => setConfirming(true)}
              >
                {space ? "删除分组" : "删除规则"}
              </button>
            ))}
          <button type="button" onClick={close}>
            取消
          </button>
          {editor.kind === "organize" ? (
            <button type="submit">完成</button>
          ) : (
            <button type="submit" disabled={saving}>
              {saving ? "保存中…" : "保存"}
            </button>
          )}
        </footer>
      </form>
    </dialog>
  );
}
