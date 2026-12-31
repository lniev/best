"use client";

import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import { ChevronLeft, ChevronRight, ImageOff, RotateCw } from "lucide-react";
import { ZoomableImage } from "./image-zoom";
import styles from "./image-preview.module.css";

export { limitPan, zoomAt } from "./image-zoom";

type ImageItem = { src: string; name: string };
const embedded = (src: string) => src.startsWith("data:image/");
type PreviewProps = ImageItem & {
  label?: string;
  className?: string;
  children?: ReactNode;
  group?: readonly ImageItem[];
  index?: number;
  onRetry?(): void;
};

/** For images the host has already supplied. Never resolve a path or request a URL here. */
export function ImagePreview({
  src, name, label, className, children, group, index = 0, onRetry,
}: PreviewProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [shown, show] = useState<{ index: number; item: ImageItem }>();
  const [failed, fail] = useState<string>();
  const grouped = group?.[index]?.src === src && group[index].name === name;
  const items = grouped ? group : [{ src, name }];
  const selected = shown && items[shown.index]?.src === shown.item.src &&
    items[shown.index].name === shown.item.name ? shown.index : -1;
  if (shown && selected === -1) show(undefined);
  if (!embedded(src) || (failed === src && !children))
    return <ImageFailure retry={onRetry && (() => { fail(undefined); onRetry(); })} />;
  return (
    <>
      <Button type="button" variant="ghost" className={[styles.preview, className].filter(Boolean).join(" ")}
        ref={trigger} aria-label={label ?? "查看图片 " + name} aria-haspopup="dialog"
        onClick={() => show({ index: grouped ? index : 0, item: { src, name } })}>
        {children ?? <img alt={name} src={src} draggable={false} onError={() => fail(src)} decoding="async" />}
      </Button>
      {shown && selected >= 0 && (
        <ImageLightbox
          src={shown.item.src} name={shown.item.name} returnFocus={trigger}
          index={selected} total={items.length}
          onStep={delta => {
            const next = (selected + delta + items.length) % items.length;
            show({ index: next, item: items[next] });
          }}
          onClose={() => show(undefined)}
          onRetry={selected === index ? onRetry : undefined}
        />
      )}
    </>
  );
}

function ImageFailure({ retry }: { retry?: () => void }) {
  return (
    <div className={styles.failed} role="status">
      <ImageOff aria-hidden />
      <span>图片暂时无法预览</span>
      {retry && (
        <Button variant="outline" type="button" size="sm" onClick={retry}>
          <RotateCw aria-hidden />重试
        </Button>
      )}
    </div>
  );
}

type LightboxProps = {
  name: string;
  src?: string;
  index?: number;
  total?: number;
  actions?: ReactNode;
  error?: boolean;
  returnFocus?: RefObject<HTMLElement | null>;
  onStep?(delta: number): void;
  onClose(): void;
  onRetry?(): void;
};

export function ImageLightbox({
  src, name, index = 0, total = 1, actions, error, returnFocus, onClose, onStep, onRetry,
}: LightboxProps) {
  const [broken, markBroken] = useState<string>();
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const pager = useRef<HTMLButtonElement>(null);
  const navigate = total > 1 ? onStep : undefined;
  if (broken !== undefined && broken !== src) markBroken(undefined);
  const failed = error || (src !== undefined && (!embedded(src) || broken === src));

  // When paging removes the focused image, retain keyboard control in the dialog.
  useLayoutEffect(() => {
    const next = pager.current;
    const dialog = next?.closest("dialog");
    if (dialog?.open && !dialog.contains(dialog.ownerDocument.activeElement))
      next?.focus({ preventScroll: true });
  }, [index, failed]);

  return (
    <Dialog
      className={styles.lightbox}
      title={<bdi title={name}>{name}</bdi>}
      onClose={onClose} returnFocus={returnFocus} dismissOnBackdrop closeLabel="关闭图片预览"
      headerActions={!failed && src ? actions : undefined}
      onKeyDown={event => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
            event.altKey || event.ctrlKey || event.metaKey || event.currentTarget.querySelector('[role="menu"]'))
          return;
        if (event.key === "Escape") onClose();
        else if (navigate && (event.key === "ArrowLeft" || event.key === "ArrowRight"))
          navigate(event.key === "ArrowLeft" ? -1 : 1);
        else return;
        event.stopPropagation();
        event.preventDefault();
      }}
      footer={navigate && (
        <>
          <IconButton type="button" aria-label="上一张图片" title="上一张图片" onClick={() => navigate(-1)}>
            <ChevronLeft aria-hidden />
          </IconButton>
          <span className={styles.page} aria-live="polite">{index + 1} / {total}</span>
          <IconButton type="button" aria-label="下一张图片" title="下一张图片"
            ref={pager} onClick={() => navigate(1)}>
            <ChevronRight aria-hidden />
          </IconButton>
        </>
      )}
    >
      <div className={styles.content}
        onTouchStart={({ touches, target }) => {
          swipe.current = navigate && touches.length === 1 &&
            !(target instanceof Element && target.closest('[data-zoom="true"]'))
            ? { x: touches[0].clientX, y: touches[0].clientY } : null;
        }}
        onTouchCancel={() => { swipe.current = null; }}
        onTouchEnd={({ changedTouches }) => {
          const start = swipe.current;
          swipe.current = null;
          if (!start || !changedTouches.length) return;
          const dx = changedTouches[0].clientX - start.x;
          const dy = changedTouches[0].clientY - start.y;
          if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.35)
            navigate?.(dx < 0 ? 1 : -1);
        }}
      >
        {failed ? (
          <ImageFailure retry={onRetry && (() => { markBroken(undefined); onRetry(); })} />
        ) : src ? (
          <ZoomableImage key={index} src={src} alt={name} onError={() => markBroken(src)} />
        ) : <span role="status">正在加载原图…</span>}
      </div>
    </Dialog>
  );
}
