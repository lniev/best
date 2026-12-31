import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, IconButton } from "@best/ui/button";
import { ChevronRight, ImageOff, Images } from "lucide-react";
import { executionImageSchema, type ExecutionImage, type ExecutionImageVariant } from "@best/contracts";
import { ImageLightbox } from "./image-preview";
import styles from "./execution-image-gallery.module.css";

export type { ExecutionImageVariant };
export type ExecutionImageSource = ExecutionImage;

export type ExecutionImageGalleryProps = {
  ids: readonly string[];
  generated?: boolean;
  /** Changing owner resets the entire gallery and cancels in-flight reads. */
  owner: string;
  load: (id: string, variant: ExecutionImageVariant, signal: AbortSignal) => Promise<ExecutionImage>;
};

type ImageLoader = ExecutionImageGalleryProps["load"];
type LoadState = { id: string; variant: ExecutionImageVariant; image?: ExecutionImage; error?: boolean };

// One read per visible tile. Streaming updates can change the callback identity
// without invalidating already decoded images or restarting a pending read.
export function useImageAsset(
  id: string,
  variant: ExecutionImageVariant,
  load: ImageLoader,
  slot?: RefObject<HTMLElement | null>,
  initial?: ExecutionImage,
) {
  const [state, update] = useState<LoadState>({ id, variant, image: initial });
  const [attempt, retry] = useState(0);
  const current = state.id === id && state.variant === variant;
  if (!current) {
    update({ id, variant, image: initial });
    retry(0);
  }
  const supplied = !!initial && !attempt;
  const read = useEffectEvent(async (signal: AbortSignal) => {
    try {
      const result = await load(id, variant, signal);
      if (!signal.aborted) update({ id, variant, image: executionImageSchema.parse(result) });
    } catch {
      if (!signal.aborted) update({ id, variant, error: true });
    }
  });
  useEffect(() => {
    if (supplied) return;
    const controller = new AbortController();
    const node = slot?.current;
    let observer: IntersectionObserver | undefined;
    if (node && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some(entry => entry.isIntersecting) || controller.signal.aborted) return;
        observer?.disconnect();
        void read(controller.signal);
      }, { rootMargin: "120px" });
      observer.observe(node);
    } else {
      // An immediately closed viewer must not issue an original-image read.
      queueMicrotask(() => { if (!controller.signal.aborted) void read(controller.signal); });
    }
    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, [id, variant, slot, supplied, attempt]);
  return {
    image: state.image,
    error: state.error,
    fail: () => update({ id, variant, error: true }),
    retry() {
      update({ id, variant });
      retry(n => n + 1);
    },
  };
}

export type ImageSelection = { id: string; original?: ExecutionImage };

export function ImageAssetDialog({ ids, index, load, original, onSelect, onClose, actions, returnFocus }: {
  ids: readonly string[];
  index: number;
  load: ImageLoader;
  original?: ExecutionImage;
  onSelect(selection: ImageSelection): void;
  onClose(): void;
  actions?(image: ExecutionImage): ReactNode;
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const { image, error, retry } = useImageAsset(ids[index], "original", load, undefined, original);
  return (
    <ImageLightbox
      name="图片预览" src={image?.dataUrl} error={error} onRetry={retry}
      index={index} total={ids.length} onClose={onClose} returnFocus={returnFocus}
      onStep={delta => onSelect({ id: ids[(index + delta + ids.length) % ids.length] })}
      actions={image && actions?.(image)}
    />
  );
}

export function ExecutionImageGallery({ ids, owner, ...props }: ExecutionImageGalleryProps) {
  return <Gallery key={owner} ids={ids} owner={owner} {...props} />;
}

function Gallery({ ids, owner, load, generated = false }: ExecutionImageGalleryProps) {
  const trackId = useId();
  const viewIds = [...new Set(ids.filter(Boolean))];
  const variant = generated && viewIds.length === 1 ? "original" : "thumbnail";
  const [expanded, setExpanded] = useState(true);
  const [preview, setPreview] = useState<ImageSelection>();
  const from = useRef<HTMLButtonElement>(null);
  const index = preview ? viewIds.indexOf(preview.id) : -1;
  if (preview && index < 0) setPreview(undefined);
  if (!viewIds.length) return null;
  return (
    <section className={styles.gallery} data-owner={owner} aria-label={generated ? "生成的图像" : "已查看的图像"}>
      {!generated && (
        <Button variant="ghost" type="button" className={styles.toggle} aria-expanded={expanded}
          aria-controls={trackId} onClick={() => setExpanded(value => !value)}>
          <Images aria-hidden />
          <span className={styles.label}>已查看 {viewIds.length} 张图像</span>
          <ChevronRight className={styles.arrow} aria-hidden />
        </Button>
      )}
      {(generated || expanded) && (
        <div className={generated ? styles.generated : styles.track} id={trackId} role="list"
          aria-label={generated ? "生成图像列表" : "图像缩略图"}>
          {viewIds.map((id, i) => (
            <Thumbnail key={id} variant={variant} owner={owner} id={id} index={i}
              active={index === i} load={load} onOpen={(trigger, original) => {
                from.current = trigger;
                setPreview({ id, original });
              }}
            />
          ))}
        </div>
      )}
      {preview && index >= 0 && (
        <ImageAssetDialog index={index} ids={viewIds} load={load} original={preview.original}
          onSelect={setPreview} onClose={() => setPreview(undefined)} returnFocus={from} />
      )}
    </section>
  );
}

function Thumbnail({ owner, id, variant, index, active, load, onOpen }: {
  owner: string;
  id: string;
  variant: ExecutionImageVariant;
  index: number;
  active: boolean;
  load: ImageLoader;
  onOpen(button: HTMLButtonElement, original?: ExecutionImage): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  // If the stream appends a second image, keep the first result decoded.
  const [requested] = useState(variant);
  const { image, error, fail, retry } = useImageAsset(id, requested, load, host);
  return (
    <div ref={host} role="listitem" className={styles.slot} data-owner={owner}
      data-state={error ? "error" : image ? "ready" : "loading"} data-active={active || undefined}>
      {error ? (
        <IconButton type="button" className={styles.retry} onClick={retry}
          title="图像加载失败，点击重试" aria-label="图像加载失败，点击重试">
          <ImageOff aria-hidden />
        </IconButton>
      ) : image ? (
        <Button variant="ghost" type="button" className={styles.thumb} aria-haspopup="dialog"
          onClick={event => onOpen(event.currentTarget, requested === "original" ? image : undefined)}
          aria-label={`查看第 ${index + 1} 张图像`}>
          <img className={styles.thumbImage} src={image.dataUrl} alt="" draggable={false} onError={fail} />
        </Button>
      ) : <span className={styles.placeholder} role="status" aria-label="正在加载图片" />}
    </div>
  );
}
