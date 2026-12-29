import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { ChevronLeft, ChevronRight, ImageOff, Images, X } from "lucide-react";
import { executionImageSchema } from "@best/contracts";
import type { ExecutionImage, ExecutionImageVariant } from "@best/contracts";
import styles from "./execution-image-gallery.module.css";

export type { ExecutionImageVariant };
export type ExecutionImageSource = ExecutionImage;

export type ExecutionImageGalleryProps = {
  ids: readonly string[];
  generated?: boolean;
  /** 稳定的唯一任务/消息标识；作为 key，变化时整体重置状态并中止在途请求。 */
  owner: string;
  load: (id: string, variant: ExecutionImageVariant, signal: AbortSignal) => Promise<ExecutionImageSource>;
};

type LoadState = { status: "loading" } | { status: "ready"; url: string } | { status: "error" };
type ImageLoader = ExecutionImageGalleryProps["load"];

export function ExecutionImageGallery({ ids, owner, ...props }: ExecutionImageGalleryProps) {
  return <Gallery key={owner} ids={ids} owner={owner} {...props} />;
}

function Gallery({ ids, owner, load, generated = false }: ExecutionImageGalleryProps) {
  const trackId = useId();
  const viewIds = ids.filter((id) => id.length > 0);
  const variant = generated && viewIds.length === 1 ? "original" : "thumbnail";
  const [expanded, setExpanded] = useState(true);
  const [preview, setPreview] = useState<{ id: string; original?: string } | null>(null);

  // 仅在当前列表仍包含该 ID 时显示预览；ID 消失后条件性清除选中状态。
  const previewIndex = preview ? viewIds.indexOf(preview.id) : -1;
  const openId = previewIndex >= 0 ? viewIds[previewIndex] : null;
  if (preview && previewIndex === -1) setPreview(null);

  const closePreview = useCallback(() => setPreview(null), []);
  const stepPreview = (delta: number) => {
    if (previewIndex < 0 || viewIds.length < 2) return;
    setPreview({ id: viewIds[(previewIndex + delta + viewIds.length) % viewIds.length] });
  };

  if (viewIds.length === 0) return null;

  return (
    <section className={styles.gallery} data-owner={owner} aria-label={generated ? "生成的图像" : "已查看的图像"}>
      {!generated && (
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={expanded}
          aria-controls={trackId}
          onClick={() => setExpanded((value) => !value)}
        >
          <Images className={styles.icon} aria-hidden="true" />
          <span className={styles.label}>已查看 {viewIds.length} 张图像</span>
          <ChevronRight className={styles.arrow} aria-hidden="true" />
        </button>
      )}
      {generated || expanded ? (
        <div
          className={generated ? styles.generated : styles.track}
          id={trackId}
          role="list"
          aria-label={generated ? "生成图像列表" : "图像缩略图"}
        >
          {viewIds.map((id, index) => (
            <Thumbnail
              key={variant + ":" + id}
              variant={variant}
              owner={owner}
              id={id}
              index={index}
              active={openId === id}
              load={load}
              onOpen={(original) => setPreview({ id, original })}
            />
          ))}
        </div>
      ) : null}
      <ImagePreviewDialog
        open={openId !== null}
        owner={owner}
        id={openId ?? ""}
        original={preview?.original}
        index={previewIndex}
        total={viewIds.length}
        load={load}
        onStep={stepPreview}
        onClose={closePreview}
      />
    </section>
  );
}

/** 加载并校验一张图；仅 signal.aborted 时忽略，网络超时等错误进入错误态可重试。 */
function useImageLoad(owner: string, id: string, variant: ExecutionImageVariant, load: ImageLoader, enabled: boolean) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const loaderRef = useRef(load);
  useLayoutEffect(() => {
    loaderRef.current = load;
  });

  useEffect(() => {
    if (!enabled || !id) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const parsed = executionImageSchema.safeParse(await loaderRef.current(id, variant, controller.signal));
        if (controller.signal.aborted) return;
        if (!parsed.success) throw new Error("unsupported image data");
        setState({ status: "ready", url: parsed.data.dataUrl });
      } catch {
        if (controller.signal.aborted) return;
        setState({ status: "error" });
      }
    })();
    return () => controller.abort();
  }, [owner, id, variant, enabled, attempt]);

  const onImageError = useCallback(() => setState({ status: "error" }), []);
  const retry = useCallback(() => {
    setState({ status: "loading" });
    setAttempt((value) => value + 1);
  }, []);
  return { state, onImageError, retry };
}

function Thumbnail(props: {
  owner: string;
  id: string;
  variant: ExecutionImageVariant;
  index: number;
  active: boolean;
  load: ImageLoader;
  onOpen: (original?: string) => void;
}) {
  const { owner, id, variant, index, active, load, onOpen } = props;
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const { state, onImageError, retry } = useImageLoad(owner, id, variant, load, visible);

  useEffect(() => {
    const node = hostRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { root: null, rootMargin: "120px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={hostRef}
      role="listitem"
      className={styles.slot}
      data-owner={owner}
      data-state={state.status}
      data-active={active ? "true" : undefined}
    >
      {state.status === "ready" ? (
        <button
          type="button"
          className={styles.thumb}
          onClick={() => onOpen(variant === "original" ? state.url : undefined)}
          aria-label={`查看第 ${index + 1} 张图像`}
        >
          <img className={styles.thumbImage} src={state.url} alt="" draggable={false} onError={onImageError} />
        </button>
      ) : state.status === "error" ? (
        <button type="button" className={styles.retry} onClick={retry} aria-label="图像加载失败，点击重试">
          <ImageOff className={styles.retryIcon} aria-hidden="true" />
        </button>
      ) : (
        <div className={styles.placeholder} aria-hidden="true" />
      )}
    </div>
  );
}

function ImagePreviewDialog(props: {
  open: boolean;
  owner: string;
  id: string;
  original?: string;
  index: number;
  total: number;
  load: ImageLoader;
  onStep: (delta: number) => void;
  onClose: () => void;
}) {
  const { open, owner, id, index, total, load, onStep, onClose } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    } else if (!open && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [open]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (!open) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      onStep(event.key === "ArrowLeft" ? -1 : 1);
    }
  };
  const stopClick = (event: ReactMouseEvent<HTMLElement>) => event.stopPropagation();
  const handleDialogClick = () => {
    if (open) onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.dialog}
      aria-label={`图像预览，第 ${index + 1} / ${total} 张`}
      onKeyDown={handleKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        if (open) onClose();
      }}
      onClick={handleDialogClick}
    >
      <div className={styles.dialogPanel} onClick={stopClick}>
        <header className={styles.dialogHeader}>
          <span className={styles.pageCount} aria-live="polite">
            {index + 1} / {total}
          </span>
          <button type="button" className={styles.dialogClose} onClick={onClose} aria-label="关闭预览">
            <X aria-hidden="true" />
          </button>
        </header>
        <div className={styles.stage} onClick={stopClick}>
          {total > 1 ? (
            <button type="button" className={`${styles.nav} ${styles.navPrev}`} onClick={() => onStep(-1)} aria-label="上一张图像">
              <ChevronLeft aria-hidden="true" />
            </button>
          ) : null}
          {open && (props.original ? (
            <img className={styles.original} src={props.original} alt="" draggable={false} />
          ) : (
            <PreviewImage key={id} id={id} owner={owner} load={load} />
          ))}
          {total > 1 ? (
            <button type="button" className={`${styles.nav} ${styles.navNext}`} onClick={() => onStep(1)} aria-label="下一张图像">
              <ChevronRight aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}

function PreviewImage({ id, owner, load }: { id: string; owner: string; load: ImageLoader }) {
  const { state, onImageError, retry } = useImageLoad(owner, id, "original", load, true);
  if (state.status === "ready") {
    return <img className={styles.original} src={state.url} alt="" draggable={false} onError={onImageError} />;
  }
  if (state.status === "error") {
    return (
      <button type="button" className={styles.stageRetry} onClick={retry} aria-label="原图加载失败，点击重试">
        <ImageOff aria-hidden="true" />
        <span>加载失败，点击重试</span>
      </button>
    );
  }
  return (
    <div className={styles.stageLoading} role="status" aria-live="polite">
      正在加载原图…
    </div>
  );
}
