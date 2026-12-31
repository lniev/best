import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ExecutionImage, ExecutionImageVariant, GeneratedImageAction } from "@best/contracts";
import { Button } from "@best/ui/button";
import { ImageAssetDialog, useImageAsset, type ImageSelection } from "@best/workspace/execution-images";
import { CircleAlert, ImageOff, Maximize } from "lucide-react";
import { Motion } from "./motion";
import { ImageTools } from "./tools";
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
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          重新填写提示词
        </Button>
      )}
    </div>
  );
}

function Retry({ retry }: { retry(): void }) {
  return (
    <Button variant="ghost" className={styles.retry} type="button" onClick={retry}>
      <ImageOff aria-hidden />
      加载失败，点击重试
    </Button>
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
  open(original?: ExecutionImage): void;
}) {
  const slot = useRef<HTMLElement>(null);
  // Keep a loaded image when an initially single result grows into a grid.
  const [variant] = useState<ExecutionImageVariant>(single ? "original" : "thumbnail");
  const { image, error, fail, retry } = useImageAsset(id, variant, load, slot);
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
          <Button
            variant="ghost"
            type="button"
            aria-haspopup="dialog"
            className={styles.open}
            aria-label={"放大第 " + (index + 1) + " 张图片"}
            onClick={() => open(variant === "original" ? image : undefined)}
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
          </Button>
        )
      )}
      {single && ready && !error && (
        <ImageTools
          id={id}
          load={load}
          original={variant === "original" ? image : undefined}
          zoom={() => open(variant === "original" ? image : undefined)}
          onAction={onAction}
          onReference={onReference}
        />
      )}
    </figure>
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
  const [selected, open] = useState<ImageSelection>();
  const index = selected ? ids.indexOf(selected.id) : -1;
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
                  open={(original) => open({ id: ids[i], original })}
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
      {selected && index >= 0 && (
        <ImageAssetDialog
          ids={ids} index={index} original={selected.original} load={load}
          onSelect={open} onClose={() => open(undefined)}
          actions={image => (onAction || onReference) && (
            <ImageTools
              key={selected.id}
              id={selected.id} load={load} original={image}
              onAction={onAction} onReference={onReference}
              close={() => open(undefined)}
            />
          )}
        />
      )}
    </section>
  );
}

export function GeneratedImages(props: GeneratedImagesProps) {
  return <Gallery key={props.taskId} {...props} />;
}
