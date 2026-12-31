import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { Menu } from "@best/ui/menu";
import { ManagementNotice } from "../../../_components/management";
import type { CloudAttachment } from "@best/contracts";
import {
  ArrowLeft,
  Ellipsis,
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
  const [deleteError, setDeleteError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const returnButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const chatPanel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    returnButton.current?.focus({ preventScroll: true });
  }, []);
  useLayoutEffect(() => {
    if (chatOpen)
      chatPanel.current
        ?.querySelector("textarea")
        ?.focus({ preventScroll: true });
  }, [chatOpen]);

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

  const closeChat = () => {
    setChatOpen(false);
    requestAnimationFrame(() =>
      askButton.current?.focus({ preventScroll: true }),
    );
  };
  const askAI = () => {
    if (chatOpen) {
      closeChat();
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
    setDeleteError("");
    setDeleting(true);
    try {
      await store.removeLocal(item.id, item.version);
      back();
    } catch {
      setDeleteError("删除失败，请核对资料后重试。");
    } finally {
      setDeleting(false);
    }
  };

  const remove = store.native ? "移至回收站" : "删除本机副本";

  return (
    <div className={styles.detail}>
      <div className={styles.detailMain}>
        <div className={styles.detailToolbar}>
          <IconButton
            ref={returnButton}
            type="button"
            onClick={back}
            aria-label="返回资料"
            title="返回资料"
          >
            <ArrowLeft aria-hidden />
          </IconButton>
          <h2 title={item.name}>{item.name}</h2>
          <IconButton
            type="button"
            onClick={() =>
              store.change((c) => ({
                ...c,
                stars: c.stars.includes(item.id)
                  ? c.stars.filter((id) => id !== item.id)
                  : [...c.stars, item.id],
              }))
            }
            aria-pressed={starred}
            title={starred ? "取消收藏" : "收藏"}
            aria-label={starred ? "取消收藏" : "收藏"}
          >
            <Star fill={starred ? "currentColor" : "none"} aria-hidden />
          </IconButton>
          {item.page && value && (
            <IconButton
              type="button"
              title="编辑"
              aria-label="编辑"
              onClick={() => edit(item.name, currentText, item.id)}
            >
              <Pencil aria-hidden />
            </IconButton>
          )}
          <Menu.Root modal={false}>
            <Menu.Trigger
              ref={moreButton}
              render={
                <IconButton
                  type="button"
                  title="更多操作"
                  aria-label="更多操作"
                />
              }
            >
              <Ellipsis aria-hidden />
            </Menu.Trigger>
            <Menu.Content
              aria-label="资料操作"
              positioner={{ align: "end" }}
              finalFocus={() => !document.querySelector("dialog[open]")}
            >
              <Menu.Item
                onClick={() => {
                  moreButton.current?.focus({ preventScroll: true });
                  organize();
                }}
              >
                <Link2 aria-hidden />
                关联分组
              </Menu.Item>
              {attach && value && (
                <Menu.Item onClick={() => attach([value])}>
                  <UploadCloud aria-hidden />
                  添加到主聊天
                </Menu.Item>
              )}
              {deletable && (
                <Menu.Item
                  tone="danger"
                  onClick={() => {
                    setDeleteError("");
                    setConfirmDelete(true);
                  }}
                >
                  <Trash2 aria-hidden />
                  {remove}
                </Menu.Item>
              )}
            </Menu.Content>
          </Menu.Root>
          <Button
            ref={askButton}
            type="button"
            variant="outline"
            onClick={askAI}
            aria-pressed={chatOpen}
          >
            <Sparkles aria-hidden />问 AI
          </Button>
        </div>
        <div className={styles.detailMeta}>
          <bdi title={item.path}>{item.path}</bdi>
          <span>
            {[sources[item.source], categoryLabels[item.type], sizeLabel]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </div>
        <div className={styles.detailPreview}>
          {loading && (
            <ManagementNotice tone="progress">正在加载资料…</ManagementNotice>
          )}
          {!loading && error && (
            <ManagementNotice
              tone="danger"
              actions={
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setAttempt((a) => a + 1)}
                >
                  <RotateCcw aria-hidden />
                  重试
                </Button>
              }
            >
              {error}
            </ManagementNotice>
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
        <aside ref={chatPanel} className={styles.detailChat} hidden={!chatOpen}>
          <CloudSideChat
            resource={chatResource}
            back={closeChat}
            active={chatOpen}
          />
        </aside>
      )}
      {deletable && confirmDelete && (
        <Dialog
          size="sm"
          title={remove + "？"}
          description={
            <>
              「<bdi>{item.name}</bdi>」
              {store.native
                ? "将移到本机 .best/Trash。"
                : "的本机副本将被删除。"}
            </>
          }
          initialFocus={cancel}
          returnFocus={moreButton}
          onClose={() => setConfirmDelete(false)}
          showClose={false}
          busy={deleting}
          footer={
            <>
              <Button
                ref={cancel}
                type="button"
                variant="outline"
                disabled={deleting}
                onClick={() => setConfirmDelete(false)}
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                loading={deleting}
                onClick={() => void doDelete()}
              >
                {remove}
              </Button>
            </>
          }
        >
          {deleteError && (
            <ManagementNotice tone="danger">{deleteError}</ManagementNotice>
          )}
        </Dialog>
      )}
    </div>
  );
}
