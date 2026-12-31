import { useLayoutEffect, useRef, useState } from "react";
import styles from "./chat.module.css";

const defaultWidth = 252;
const minimumWidth = 188;

export function useSidebarWidth(enabled: boolean, inspectorWidth = 0) {
  const [preferred, change] = useState(defaultWidth);
  const [max, setMaxWidth] = useState(400);
  useLayoutEffect(() => {
    if (!enabled) return;
    function measure() {
      setMaxWidth(
        Math.max(minimumWidth, Math.min(400, window.innerWidth - 52 - inspectorWidth - 380)),
      );
    }
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [enabled, inspectorWidth]);
  return { width: Math.min(preferred, max), max, change };
}

export function SidebarDivider({
  width,
  max,
  change,
}: {
  width: number;
  max: number;
  change(value: number): void;
}) {
  const start = useRef<number | null>(null);
  function resize(value: number) {
    change(Math.min(max, Math.max(minimumWidth, Math.round(value))));
  }
  return (
    <div
      className={styles.divider}
      role="separator"
      aria-label="调整项目栏宽度"
      aria-orientation="vertical"
      aria-valuemin={minimumWidth}
      aria-valuemax={max}
      aria-valuenow={width}
      title="拖动调整宽度，双击恢复默认"
      tabIndex={0}
      onDoubleClick={() => change(defaultWidth)}
      onPointerDown={(event) => {
        if (event.button || !event.isPrimary) return;
        event.preventDefault();
        start.current = event.clientX - width;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (
          start.current !== null &&
          event.currentTarget.hasPointerCapture(event.pointerId)
        )
          resize(event.clientX - start.current);
      }}
      onLostPointerCapture={() => {
        start.current = null;
      }}
      onKeyDown={(event) => {
        const value = {
          ArrowLeft: width - 12,
          ArrowRight: width + 12,
          Home: minimumWidth,
          End: max,
        }[event.key];
        if (typeof value !== "number") return;
        event.preventDefault();
        resize(value);
      }}
    />
  );
}
