import { useLayoutEffect, useRef, useState } from "react";
import { IconButton, Button } from "@best/ui/button";
import { Maximize, Minus, Plus } from "lucide-react";
import styles from "./image-preview.module.css";

type View = { scale: number; x: number; y: number };
const fitted: View = { scale: 1, x: 0, y: 0 };

// Translation is in screen pixels. Even at a boundary the original fitted
// rectangle stays covered, so the picture cannot be dragged out of reach.
export function limitPan(view: View, width: number, height: number): View {
  const clamp = (value: number, size: number) => {
    const limit = (size * (view.scale - 1)) / 2;
    return Math.min(limit, Math.max(-limit, value));
  };
  return {
    scale: view.scale,
    x: clamp(view.x, width),
    y: clamp(view.y, height),
  };
}

export function zoomAt(
  view: View,
  factor: number,
  width: number,
  height: number,
  x = 0,
  y = 0,
  max = 8,
): View {
  const scale = Math.min(max, view.scale * factor);
  if (scale <= 1) return fitted;
  // Preserve the point under the cursor (or the centre for keyboard zoom).
  const ratio = scale / view.scale;
  return limitPan(
    {
      scale,
      x: x - (x - view.x) * ratio,
      y: y - (y - view.y) * ratio,
    },
    width,
    height,
  );
}

function anchor(button: HTMLButtonElement, clientX: number, clientY: number) {
  const rect = button.parentElement!.getBoundingClientRect();
  return [
    clientX - rect.left - rect.width / 2,
    clientY - rect.top - rect.height / 2,
  ] as const;
}

function originalScale(button: HTMLButtonElement) {
  const image = button.querySelector("img");
  return image?.naturalWidth && image.offsetWidth
    ? Math.max(1, image.naturalWidth / image.offsetWidth)
    : 1;
}

export function ZoomableImage({
  src,
  alt,
  onError,
}: {
  src: string;
  alt: string;
  onError(): void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; from: View } | null>(
    null,
  );
  const moved = useRef(false);
  const [view, setView] = useState(fitted);
  const [original, measure] = useState(1);
  const zoomed = view.scale > 1;
  const maximum = Math.max(8, original);
  const zoom = (factor: number) => {
    const node = button.current;
    if (!node || drag.current) return;
    const { offsetWidth, offsetHeight } = node;
    setView(prev => zoomAt(prev, factor, offsetWidth, offsetHeight, 0, 0, maximum));
  };

  useLayoutEffect(() => {
    const node = button.current!;
    const dialog = node.closest("dialog")!;
    const wheel = (event: WheelEvent) => {
      if (!event.deltaY || drag.current) return;
      event.preventDefault();
      event.stopPropagation();
      const { offsetWidth, offsetHeight } = node;
      const [x, y] = anchor(node, event.clientX, event.clientY);
      const unit =
        event.deltaMode === 0 ? 1 : event.deltaMode === 1 ? 16 : offsetHeight;
      const factor = Math.exp(-event.deltaY * unit * 0.0025);
      const max = Math.max(8, originalScale(node));
      setView((prev) => zoomAt(prev, factor, offsetWidth, offsetHeight, x, y, max));
    };
    const key = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing || event.keyCode === 229 ||
        drag.current ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        dialog.querySelector('[role="menu"]')
      )
        return;
      const factor =
        event.key === "+" || event.key === "="
          ? 1.25
          : event.key === "-"
            ? 0.8
            : event.key === "0"
              ? 0
              : undefined;
      if (factor === undefined) return;
      event.preventDefault();
      const { offsetWidth, offsetHeight } = node;
      const max = Math.max(8, originalScale(node));
      setView((prev) => zoomAt(prev, factor, offsetWidth, offsetHeight, 0, 0, max));
    };
    const resize = new ResizeObserver(() => {
      const { offsetWidth, offsetHeight } = node;
      const ratio = originalScale(node);
      measure(ratio);
      setView((prev) =>
        prev.scale === 1 ? prev : limitPan(
          { ...prev, scale: Math.min(prev.scale, Math.max(8, ratio)) }, offsetWidth, offsetHeight,
        ),
      );
    });
    resize.observe(node);
    // As in the tab strip, React's passive wheel handler can't cancel scrolling.
    node.addEventListener("wheel", wheel, { passive: false });
    dialog.addEventListener("keydown", key);
    return () => {
      resize.disconnect();
      node.removeEventListener("wheel", wheel);
      dialog.removeEventListener("keydown", key);
    };
  }, []);

  return (
    <>
      <div className={styles.stage}>
        <Button variant="ghost" className={styles.canvas}
          type="button"
          ref={button}
          data-zoom={zoomed}
          aria-label={zoomed ? "点击适应窗口" : "放大图片"}
          title={zoomed ? "按住拖动，点击适应窗口" : "点击或滚轮放大图片"}
          style={{
            transform:
              "translate(" +
              view.x +
              "px," +
              view.y +
              "px) scale(" +
              view.scale +
              ")",
          }}
          onClick={(event) => {
            if (event.detail && moved.current) return;
            const node = event.currentTarget;
            const [x, y] = event.detail
              ? anchor(node, event.clientX, event.clientY)
              : [0, 0];
            setView(
              zoomed
                ? fitted
                : zoomAt(view, 2, node.offsetWidth, node.offsetHeight, x, y),
            );
          }}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            moved.current = false;
            if (!zoomed) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            drag.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              from: view,
            };
          }}
          onPointerMove={(event) => {
            const gesture = drag.current;
            if (!gesture || gesture.id !== event.pointerId) return;
            const dx = event.clientX - gesture.x;
            const dy = event.clientY - gesture.y;
            if (!moved.current && Math.hypot(dx, dy) < 4) return;
            moved.current = true;
            const { from } = gesture;
            const { offsetWidth, offsetHeight } = event.currentTarget;
            setView(
              limitPan(
                { scale: from.scale, x: from.x + dx, y: from.y + dy },
                offsetWidth,
                offsetHeight,
              ),
            );
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        >
          <img src={src} alt={alt} onError={onError} draggable={false} />
        </Button>
      </div>
      <div className={styles.toolbar} role="group" aria-label="图片缩放">
        <IconButton type="button" title="缩小 (-)" aria-label="缩小" disabled={!zoomed}
          onClick={() => zoom(0.8)}><Minus aria-hidden /></IconButton>
        <Button type="button" variant="ghost" title="原始尺寸" aria-label="原始尺寸"
          onClick={() => setView({ ...fitted, scale: original })}>
          {Math.max(1, Math.round(100 * view.scale / original))}%
        </Button>
        <IconButton type="button" title="放大 (+)" aria-label="放大" disabled={view.scale >= maximum}
          onClick={() => zoom(1.25)}><Plus aria-hidden /></IconButton>
        <IconButton type="button" title="适应窗口 (0)" aria-label="适应窗口"
          onClick={() => setView(fitted)}><Maximize aria-hidden /></IconButton>
      </div>
    </>
  );
}
