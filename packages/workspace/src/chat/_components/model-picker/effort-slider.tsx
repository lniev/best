// Adapted from Orca 1.4.214 NativeChatEffortSlider.tsx (MIT,
// desktop/third-party/orca-LICENSE.txt). Track a held level by value so a
// changing host list can never turn a release into a different selection.
import { useRef, useState } from "react";
import styles from "./picker.module.css";

type Stop = { value: string; label: string };
type Props = {
  stops: readonly Stop[];
  value: string;
  defaultLabel?: string;
  disabled?: boolean;
  onChange(value: string): void;
};

const THUMB_PX = 22;
const KEY_STEPS: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowUp: 1,
  PageUp: 1,
  ArrowLeft: -1,
  ArrowDown: -1,
  PageDown: -1,
};

const along = (fraction: number, inset: number): string =>
  `calc(${inset}px + ${fraction} * (100% - ${THUMB_PX}px))`;

export function EffortSlider({
  stops,
  value,
  defaultLabel,
  disabled,
  onChange,
}: Props) {
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{
    pointerId: number;
    value: string;
    x: number;
    moved: boolean;
    f: number;
    stopsKey: string;
  } | null>(null);
  const count = stops.length;
  const stopsKey = stops.map((stop) => stop.value).join("\u0000");
  const off = disabled || count < 2;
  const fractionOf = (index: number): number =>
    count <= 1 ? 0 : index / (count - 1);
  const restIndex = stops.findIndex((stop) => stop.value === value);
  const dragIndex = drag
    ? stops.findIndex((stop) => stop.value === drag.value)
    : -1;
  const index = dragIndex !== -1 ? dragIndex : restIndex;
  const f =
    index < 0
      ? 0
      : dragIndex !== -1 && drag?.moved && drag.stopsKey === stopsKey
        ? drag.f
        : fractionOf(index);
  const current = stops[index];
  const glide = { transform: `translateX(${f * 100}%)` };
  const commit = (next: number) => {
    const stop = stops[next];
    if (stop && stop.value !== value) onChange(stop.value);
  };
  const pointAt = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width <= THUMB_PX) return { f: 0, index: 0 };
    const raw = (clientX - rect.left - THUMB_PX / 2) / (rect.width - THUMB_PX);
    const fraction = Math.min(1, Math.max(0, raw));
    return { f: fraction, index: Math.round(fraction * (count - 1)) };
  };
  const label = current?.label ?? "—";
  const title =
    current?.value === "default" && defaultLabel
      ? "默认（" + defaultLabel + "）"
      : label;
  return (
    <div className={styles.effort}>
      <span aria-hidden className={styles.level} title={title}>
        {stops.map((stop) => (
          <span key={stop.value}>{stop.label}</span>
        ))}
        <bdi>{label}</bdi>
      </span>
      <div
        ref={track}
        role="slider"
        aria-label="思考强度"
        aria-orientation="horizontal"
        aria-disabled={off || undefined}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={Math.max(index, 0)}
        aria-valuetext={label}
        title={"思考强度 · " + title}
        tabIndex={off ? undefined : 0}
        data-dragging={drag?.moved || undefined}
        className={styles.track}
        onPointerDown={(event) => {
          if (off || drag || event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // An already-released pointer may no longer be captured.
          }
          const at = pointAt(event.clientX);
          setDrag({
            pointerId: event.pointerId,
            x: event.clientX,
            moved: false,
            value: stops[at.index].value,
            f: fractionOf(at.index),
            stopsKey,
          });
        }}
        onPointerMove={(event) => {
          if (
            off ||
            drag?.pointerId !== event.pointerId ||
            (!drag.moved && Math.abs(event.clientX - drag.x) < 3)
          )
            return;
          const at = pointAt(event.clientX);
          setDrag({
            ...drag,
            moved: true,
            value: stops[at.index].value,
            f: at.f,
            stopsKey,
          });
        }}
        onPointerUp={(event) => {
          if (drag?.pointerId !== event.pointerId) return;
          setDrag(null);
          if (!off && dragIndex !== -1) commit(dragIndex);
        }}
        onPointerCancel={(event) => {
          if (drag?.pointerId === event.pointerId) setDrag(null);
        }}
        onLostPointerCapture={(event) => {
          if (drag?.pointerId === event.pointerId) setDrag(null);
        }}
        onKeyDown={(event) => {
          if (off || event.nativeEvent.isComposing || event.keyCode === 229 ||
              event.metaKey || event.altKey || event.ctrlKey) return;
          const step = KEY_STEPS[event.key];
          const next =
            step !== undefined
              ? Math.min(count - 1, Math.max(0, restIndex + step))
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? count - 1
                  : null;
          if (next === null) return;
          event.preventDefault();
          event.stopPropagation();
          setDrag(null);
          commit(next);
        }}
      >
        <span aria-hidden className={styles.railTrack}>
          {current && (
            <span className={styles.glide} style={glide}>
              <span className={styles.fill} />
            </span>
          )}
        </span>
        {stops.map((stop, i) => (
          <span
            key={stop.value}
            aria-hidden
            data-effort-stop={stop.value}
            data-on={(!!current && fractionOf(i) <= f + 0.001) || undefined}
            className={styles.tick}
            style={{ left: along(fractionOf(i), THUMB_PX / 2) }}
          />
        ))}
        {current && (
          <span aria-hidden className={styles.glide} style={glide}>
            <span data-effort-thumb="" className={styles.thumb} />
          </span>
        )}
      </div>
    </div>
  );
}
