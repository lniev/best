import { useEffect, useMemo, useRef, useState } from "react";
import type { CloudAttachment } from "@best/contracts";
import {
  ArrowLeft,
  Link2,
  Pencil,
  RotateCcw,
  Sparkles,
  Star,
  Trash2,
  UploadCloud,
} from "lucide-react";
import { categoryLabels, sources, type Resource } from "./model";
import { useCatalog } from "./catalog";
import { ResourcePreview } from "./preview";
import { CloudSideChat, type ResourceChat } from "../cloud-side-chat";
import styles from "./space.module.css";

function fmtSize(n?: number): string | null {
  if (n == null) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function ResourceDetail({
  item,
  items,
  store,
  back,
  attach,
  organize,
  edit,
}: {
  item: Resource;
  items: Resource[];
  store: ReturnType<typeof useCatalog>;
  back: () => void;
  attach?: (files: CloudAttachment[]) => void;
  organize: () => void;
  edit: (name: string, body: string, id?: string) => void;
}) {
  const [prevItem, setPrevItem] = useState(item);
  const [value, setValue] = useState<CloudAttachment | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [prevAttempt, setPrevAttempt] = useState(attempt);
  const [slide, setSlide] = useState(0);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatMounted, setChatMounted] = useState(false);
  const [quote, setQuote] = useState<{ key: number; text: string } | undefined>(
    undefined,
  );
  const quoteKey = useRef(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  if (prevItem !== item || prevAttempt !== attempt) {
    setPrevItem(item);
    setPrevAttempt(attempt);
    setValue(null);
    setSlide(0);
    setError("");
    setLoading(true);
    setConfirmDelete(false);
  }

  useEffect(() => {
    const ac = new AbortController();
    item
      .read(ac.signal)
      .then((v) => {
        if (ac.signal.aborted) return;
        setValue(v);
        setError("");
        setLoading(false);
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        setError("读取失败，请重试");
        setLoading(false);
      });
    return () => ac.abort();
  }, [item, attempt]);

  const starred = store.catalog.stars.includes(item.id);
  const sizeLabel = fmtSize(item.size);
  const currentText = value && value.kind === "text" ? value.text : "";
  const nonCloud = item.source !== "cloud";
  const deletable = item.source === "local";

  const openChat = () => {
    setChatMounted(true);
    setChatOpen(true);
  };

  const askAI = () => {
    if (chatOpen) {
      setChatOpen(false);
      return;
    }
    setQuote(undefined);
    openChat();
  };

  const onQuote = (text: string) => {
    quoteKey.current += 1;
    setQuote({ key: quoteKey.current, text });
    openChat();
  };

  const chatResource: ResourceChat = useMemo(
    () => ({
      name: item.name,
      current: value ?? undefined,
      local: nonCloud,
      initialId: store.catalog.threads[item.id],
      onRoute: (id: string | null) => {
        store.change((c) => {
          const threads = { ...c.threads };
          if (id) threads[item.id] = id;
          else delete threads[item.id];
          return { ...c, threads };
        });
      },
      quote,
      extras: items
        .filter((i) => i.id !== item.id)
        .map((i) => ({ id: i.id, name: i.name, read: i.read })),
      save: (body: string, replace: boolean) => {
        edit(item.name, body, replace ? item.id : undefined);
      },
      editable: !!item.page,
    }),
    [item, items, store, value, nonCloud, quote, edit],
  );

  const doDelete = async () => {
    if (deleting) return;
    setDeleting(true);
    try {
      await store.removeLocal(item.id, item.version);
      back();
    } catch {
      setError("删除失败，请稍后重试");
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className={styles.detail}>
      <div className={styles.detailMain}>
        <div className={styles.detailToolbar}>
          <button
            type="button"
            className={styles.iconButton}
            onClick={back}
            title="返回资料"
          >
            <ArrowLeft size={16} />
            <span>返回资料</span>
          </button>
          <h2 className={styles.detailTitle}>{item.name}</h2>
          <button
            type="button"
            className={styles.iconButton}
            onClick={() =>
              store.change((c) => ({
                ...c,
                stars: starred
                  ? c.stars.filter((s) => s !== item.id)
                  : [...c.stars, item.id],
              }))
            }
            title={starred ? "取消收藏" : "收藏"}
          >
            <Star size={16} fill={starred ? "currentColor" : "none"} />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            onClick={organize}
          >
            <Link2 size={16} />
            <span>关联分组</span>
          </button>
          {item.page && value && (
            <button
              type="button"
              className={styles.iconButton}
              onClick={() => edit(item.name, currentText, item.id)}
            >
              <Pencil size={16} />
              <span>编辑</span>
            </button>
          )}
          {deletable &&
            (confirmDelete ? (
              <span className={styles.confirmInline}>
                <span>
                  {store.native ? "移到 .best/Trash？" : "确认删除本机副本?"}
                </span>
                <button
                  type="button"
                  className={styles.dangerButton}
                  disabled={deleting}
                  onClick={() => {
                    void doDelete();
                  }}
                >
                  确认
                </button>
                <button
                  type="button"
                  className={styles.iconButton}
                  onClick={() => setConfirmDelete(false)}
                >
                  取消
                </button>
              </span>
            ) : (
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 size={16} />
                <span>{store.native ? "移至回收站" : "删除本机副本"}</span>
              </button>
            ))}
          <span className={styles.toolbarSpacer} />
          {attach && value && (
            <button
              type="button"
              className={styles.iconButton}
              onClick={() => attach([value])}
            >
              <UploadCloud size={16} />
              <span>添加到主聊天</span>
            </button>
          )}
          <button type="button" className={styles.iconButton} onClick={askAI}>
            <Sparkles size={16} />
            <span>问 AI</span>
          </button>
        </div>
        <div className={styles.detailMeta}>
          <span>来源：{sources[item.source]}</span>
          <span>路径：{item.path}</span>
          <span>类型：{categoryLabels[item.type]}</span>
          {sizeLabel && <span>大小：{sizeLabel}</span>}
        </div>
        <div className={styles.detailPreview}>
          {loading && <div className={styles.detailLoading}>加载中…</div>}
          {!loading && error && (
            <div className={styles.detailError}>
              <span>预览加载失败，请稍后重试</span>
              <button
                type="button"
                className={styles.iconButton}
                onClick={() => setAttempt((a) => a + 1)}
              >
                <RotateCcw size={16} />
                <span>重试</span>
              </button>
            </div>
          )}
          {!loading && !error && value && (
            <ResourcePreview
              item={item}
              value={value}
              slide={slide}
              onSlide={setSlide}
              quote={onQuote}
            />
          )}
        </div>
      </div>
      {chatMounted && (
        <aside
          className={chatOpen ? styles.detailChat : styles.detailChatHidden}
          aria-hidden={!chatOpen}
        >
          <CloudSideChat
            resource={chatResource}
            back={() => setChatOpen(false)}
            active={chatOpen}
          />
        </aside>
      )}
    </div>
  );
}
