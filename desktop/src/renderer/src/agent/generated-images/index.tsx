import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  executionImageSchema,
  type ExecutionImage,
  type ExecutionImageVariant,
  type GeneratedImageAction,
} from "@best/contracts";
import {
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ImageOff,
  Maximize,
  X,
} from "lucide-react";
import { Motion } from "./motion";
import { ImageTools } from "./tools";
import { ZoomableImage } from "./zoom";
import styles from "./images.module.css";

export type GeneratedImagesProps = {
  taskId: string;
  ids: readonly string[];
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  startedAt?: number;
  finishedAt?: number;
  expected?: number;
  load(
    id: string,
    variant: ExecutionImageVariant,
    signal: AbortSignal,
  ): Promise<ExecutionImage>;
  onAction?(
    id: string,
    action: GeneratedImageAction["action"],
  ): Promise<boolean>;
  onReference?(image: ExecutionImage): void;
  onRetry?(): void;
  children?: ReactNode;
};

const labels = {
  running: "正在生成图片",
  completed: "已生成图片",
  failed: "图片生成失败",
  cancelled: "已取消图片生成",
  interrupted: "图片生成已中断",
};

function Elapsed({ start, end }: { start: number; end?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (end !== undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [end]);
  const seconds = end === undefined
    ? Math.floor((now - start) / 1000)
    : Math.round((end - start) / 1000);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return (
    <>
      <b>·</b>
      <time dateTime={"PT" + seconds + "S"}>{seconds}s</time>
    </>
  );
}

function Status({
  count,
  total,
  status,
  startedAt,
  finishedAt,
  onRetry,
}: Pick<
  GeneratedImagesProps,
  "status" | "startedAt" | "finishedAt" | "onRetry"
> & {
  count: number;
  total?: number;
}) {
  const busy = status === "running";
  const complete = status === "completed" && count > 0;
  const label =
    status === "completed" && !count ? "未收到生成的图片" : labels[status];
  return (
    <div className={styles.status} data-busy={busy || undefined}>
      {busy ? (
        <svg className={styles.spinner} viewBox="0 0 24 24" aria-hidden>
          <circle cx="12" cy="12" r="8.5" opacity=".18" />
          <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" />
        </svg>
      ) : complete ? (
        <svg className={styles.tick} viewBox="0 0 24 24" aria-hidden>
          <path d="m5 12 4.5 4.5L19 6.8" />
        </svg>
      ) : (
        <CircleAlert aria-hidden />
      )}
      <span className={styles.label} data-highlight={label} aria-live="polite">
        {label}
      </span>
      {total && total > 1 ? (
        <span aria-live="polite">
          {count} / {total}
        </span>
      ) : busy && count > 0 && total === undefined ? (
        <span aria-live="polite">{count} 张</span>
      ) : null}
      {startedAt !== undefined && (busy || finishedAt !== undefined) && (
        <Elapsed start={startedAt} end={busy ? undefined : finishedAt} />
      )}
      {!busy && (!complete || count < (total ?? count)) && onRetry && (
        <button type="button" onClick={onRetry}>
          重新填写提示词
        </button>
      )}
    </div>
  );
}

// Keep one request per mounted image, even when a streaming update changes
// the loader function or appends another image to the turn.
function useImage(
  id: string,
  variant: ExecutionImageVariant,
  load: GeneratedImagesProps["load"],
  slot?: RefObject<HTMLElement | null>,
) {
  const [image, setImage] = useState<ExecutionImage>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const read = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const result = await load(id, variant, signal);
      if (!signal.aborted) setImage(executionImageSchema.parse(result));
    } catch {
      if (!signal.aborted) setError(true);
    }
  });
  useEffect(() => {
    const controller = new AbortController();
    const node = slot?.current;
    let observer: IntersectionObserver | undefined;
    if (node && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting || controller.signal.aborted) return;
          observer?.disconnect();
          void read(controller.signal);
        },
        { rootMargin: "120px" },
      );
      observer.observe(node);
    } else {
      // An immediately closed viewer must not issue an original-image IPC read.
      queueMicrotask(() => {
        if (!controller.signal.aborted) void read(controller.signal);
      });
    }
    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, [id, variant, slot, attempt]);
  return {
    image,
    error,
    fail: () => setError(true),
    retry() {
      setImage(undefined);
      setError(false);
      setAttempt((n) => n + 1);
    },
  };
}

function Retry({ retry }: { retry(): void }) {
  return (
    <button className={styles.retry} type="button" onClick={retry}>
      <ImageOff aria-hidden />
      加载失败，点击重试
    </button>
  );
}

type Selected = Pick<
  GeneratedImagesProps,
  "load" | "onAction" | "onReference"
> & {
  id: string;
  index: number;
};

function Tile({
  id,
  index,
  single,
  reveal,
  open,
  load,
  onAction,
  onReference,
}: Selected & {
  single: boolean;
  reveal: boolean;
  open(): void;
}) {
  const slot = useRef<HTMLElement>(null);
  // Keep a loaded image when an initially single result grows into a grid.
  const [variant] = useState<ExecutionImageVariant>(single ? "original" : "thumbnail");
  const { image, error, fail, retry } = useImage(id, variant, load, slot);
  const [ready, setReady] = useState(false);
  // Keep the moving background during decoding and the crossfade, never on
  // reopened historical turns. This timer releases a canvas, not a result.
  const [background, setBackground] = useState(reveal);
  useEffect(() => {
    if (!ready || !background) return;
    const timer = window.setTimeout(
      () => setBackground(false),
      single ? 800 : 520,
    );
    return () => window.clearTimeout(timer);
  }, [ready, background, single]);
  return (
    <figure ref={slot} data-ready={(ready && !error) || undefined}>
      {background && reveal && !error && (
        <Motion index={index} single={single} />
      )}
      {error ? (
        <Retry retry={retry} />
      ) : (
        image && (
          <button
            type="button"
            className={styles.open}
            aria-label={"放大第 " + (index + 1) + " 张图片"}
            onClick={open}
            disabled={!ready}
          >
            <img
              alt={"生成的图片 " + (index + 1)}
              draggable={false}
              src={image.dataUrl}
              onLoad={() => setReady(true)}
              onError={fail}
            />
            {!single && <Maximize aria-hidden />}
          </button>
        )
      )}
      {single && ready && !error && (
        <ImageTools
          id={id}
          load={load}
          original={variant === "original" ? image : undefined}
          zoom={open}
          onAction={onAction}
          onReference={onReference}
        />
      )}
    </figure>
  );
}

function Original({
  id,
  index,
  load,
  onAction,
  onReference,
  close,
}: Selected & { close(): void }) {
  const { image, error, fail, retry } = useImage(id, "original", load);
  if (error) return <Retry retry={retry} />;
  if (!image) return <span role="status">正在加载原图…</span>;
  return (
    <>
      <ZoomableImage
        src={image.dataUrl}
        onError={fail}
        alt={"生成的原图 " + (index + 1)}
      />
      {(onAction || onReference) && (
        <ImageTools
          id={id}
          load={load}
          original={image}
          onAction={onAction}
          onReference={onReference}
          close={close}
        />
      )}
    </>
  );
}

function Viewer({
  ids,
  index,
  open,
  close,
  load,
  onAction,
  onReference,
}: Pick<GeneratedImagesProps, "ids" | "load" | "onAction" | "onReference"> & {
  index: number;
  open(id: string): void;
  close(): void;
}) {
  const modal = useRef<HTMLDialogElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const dialog = modal.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const current = ids[index];
  useLayoutEffect(() => {
    // Replacing a focused image removes its button. Keep subsequent arrow
    // and zoom keys in the dialog without moving focus off a nav control.
    const dialog = modal.current;
    if (dialog?.open && !dialog.contains(document.activeElement))
      dialog.focus({ preventScroll: true });
  }, [current]);
  function step(direction: number) {
    open(ids[(index + direction + ids.length) % ids.length]);
  }
  return (
    <dialog
      ref={modal}
      className={styles.viewer}
      aria-label="图片预览"
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.currentTarget.querySelector('[role="menu"]')
        )
          return;
        if (event.key === "Escape") close();
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight")
          step(event.key === "ArrowLeft" ? -1 : 1);
        else return;
        event.stopPropagation();
        event.preventDefault();
      }}
      onTouchStart={({ touches, target }) => {
        start.current =
          touches.length === 1 &&
          !(target instanceof Element && target.closest('[data-zoom="true"]'))
            ? { x: touches[0].clientX, y: touches[0].clientY }
            : null;
      }}
      onTouchCancel={() => {
        start.current = null;
      }}
      onTouchEnd={({ changedTouches }) => {
        const origin = start.current;
        start.current = null;
        if (!origin || !changedTouches.length) return;
        const dx = changedTouches[0].clientX - origin.x;
        const dy = changedTouches[0].clientY - origin.y;
        if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.35)
          step(dx < 0 ? 1 : -1);
      }}
    >
      <button
        className={styles.close}
        type="button"
        onClick={close}
        aria-label="关闭大图"
      >
        <X aria-hidden />
      </button>
      <Original
        key={current}
        id={current}
        index={index}
        load={load}
        onAction={onAction}
        onReference={onReference}
        close={close}
      />
      {ids.length > 1 && (
        <>
          <button
            className={styles.previous}
            type="button"
            onClick={() => step(-1)}
            aria-label="上一张"
          >
            <ChevronLeft aria-hidden />
          </button>
          <span className={styles.number} aria-live="polite">
            {index + 1} / {ids.length}
          </span>
          <button
            className={styles.next}
            type="button"
            onClick={() => step(1)}
            aria-label="下一张"
          >
            <ChevronRight aria-hidden />
          </button>
        </>
      )}
    </dialog>
  );
}

function Gallery(props: GeneratedImagesProps) {
  const { taskId, expected, status, load, onAction, onReference } = props;
  const ids = [...new Set(props.ids.filter(Boolean))];
  const busy = status === "running";
  const [reveal] = useState(busy);
  const total =
    expected && Number.isSafeInteger(expected) && expected > 0 && expected <= 24
      ? Math.max(expected, ids.length)
      : busy
        ? undefined
        : ids.length;
  const count = busy ? Math.max(1, total ?? ids.length) : ids.length;
  const [selected, open] = useState<string>();
  const index = selected ? ids.indexOf(selected) : -1;
  if (selected && index < 0) open(undefined);
  return (
    <section
      data-owner={taskId}
      className={styles.root}
      aria-label="生成的图像"
    >
      <Status
        count={ids.length}
        total={total}
        status={status}
        startedAt={props.startedAt}
        finishedAt={props.finishedAt}
        onRetry={props.onRetry}
      />
      {props.children}
      {count > 0 && (
        <div className={styles.viewport} data-count={count}>
          <div className={styles.gallery}>
            {Array.from({ length: count }, (_, i) =>
              ids[i] ? (
                <Tile
                  key={ids[i]}
                  index={i}
                  id={ids[i]}
                  single={count === 1}
                  reveal={reveal && (busy || status === "completed")}
                  open={() => open(ids[i])}
                  load={load}
                  onAction={onAction}
                  onReference={onReference}
                />
              ) : (
                <figure
                  key={"pending-" + i}
                  aria-label={"正在生成第 " + (i + 1) + " 张图片"}
                >
                  <Motion index={i} single={count === 1} />
                </figure>
              ),
            )}
          </div>
        </div>
      )}
      {index >= 0 && (
        <Viewer
          ids={ids}
          index={index}
          open={open}
          close={() => open(undefined)}
          load={load}
          onAction={onAction}
          onReference={onReference}
        />
      )}
    </section>
  );
}

export function GeneratedImages(props: GeneratedImagesProps) {
  return <Gallery key={props.taskId} {...props} />;
}
