// Frame cadence and reveal consumption adapted from Orca
// src/renderer/src/components/native-chat/markdown/use-native-chat-paced-text.ts
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.
// The scheduler (src/shared/native-chat/transcript/row-content/native-chat-reveal-scheduler.ts)
// and reveal (src/shared/native-chat/transcript/row-content/native-chat-text-reveal.ts)
// are provided by stream-clock.ts and stream-reveal.ts.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  createNativeChatRevealScheduler,
  documentInputPending,
  NATIVE_CHAT_WHOLE_REDRAW_STEP_MS,
} from "./stream-clock";
import { advance, arrive, prefix, settled, type Reveal } from "./stream-reveal";
import type { LocalTask } from "@best/desktop-sdk";

/** One shared clock for every streaming reply in the window. */
const sharedFrames = createNativeChatRevealScheduler(
  15,
  0.4,
  documentInputPending,
);

type State = {
  taskId: string;
  seq: number | null;
  status: LocalTask["status"];
  active: boolean;
  reveal: Reveal;
  frame: { id: number } | null;
  started?: number;
};

export type StreamRevealInput = {
  taskId: string;
  /** Seq of the turn's last answer block, or null when its last block is not one. */
  seq: number | null;
  /** Visible text of that last answer block, or "". */
  text: string;
  status: LocalTask["status"];
  active: boolean;
  onReveal?(): void;
};

const isPaceable = () =>
  typeof window !== "undefined" &&
  typeof window.requestAnimationFrame === "function" &&
  typeof window.matchMedia === "function" &&
  typeof document !== "undefined" &&
  !document.hidden &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Smoothly reveals only the tail answer block of a live turn. History, tools,
 * intermediate blocks, stopping/failing/waiting turns, non-prefix replacements
 * and inactive windows show the full text immediately.
 */
export function useStreamReveal({
  taskId,
  seq,
  text,
  status,
  active,
  onReveal,
}: StreamRevealInput): string {
  const [clock] = useState(sharedFrames);
  const [painted, setPainted] = useState(text);
  const st = useRef<State>({
    taskId,
    seq,
    status,
    active,
    reveal: settled(text),
    frame: null,
  });

  const cancel = useCallback(() => {
    const pending = st.current.frame;
    if (!pending) return;
    st.current.frame = null;
    clock.cancel(pending.id);
  }, [clock]);

  const settle = useCallback(
    (value: string) => {
      cancel();
      st.current.started = undefined;
      st.current.reveal = settled(value);
      setPainted(value);
    },
    [cancel],
  );

  /** One frame at a time; appended text only extends what the step reads. */
  const arm = useCallback(
    function requestNext() {
      const s = st.current;
      if (s.frame || s.reveal.arrivals.length === 0) return;
      s.frame = {
        id: clock.request(() => {
          s.frame = null;
          const start = clock.now();
          const next = advance(s.reveal, start);
          if (next.shown !== s.reveal.shown) s.started = start;
          s.reveal = next;
          setPainted(prefix(next));
          if (next.arrivals.length > 0) requestNext();
        }),
      };
    },
    [clock],
  );

  useLayoutEffect(() => {
    const prev = st.current;
    const continuing =
      prev.taskId === taskId &&
      prev.active &&
      active &&
      prev.status === "running" &&
      (status === "running" || status === "completed") &&
      seq !== null &&
      isPaceable();
    const base = prev.seq === seq ? prev.reveal : settled("");
    prev.taskId = taskId;
    prev.seq = seq;
    prev.status = status;
    prev.active = active;
    if (!continuing) {
      settle(text);
      return;
    }
    const next = arrive(base, text, clock.now(), status === "completed");
    prev.reveal = next;
    if (next.arrivals.length > 0) arm();
    else cancel();
    setPainted(prefix(next));
  }, [taskId, seq, status, active, text, clock, arm, cancel, settle]);

  useLayoutEffect(() => {
    const s = st.current;
    if (s.started === undefined) return;
    const started = s.started;
    s.started = undefined;
    onReveal?.();
    const cost = clock.now() - started;
    clock.stepCost?.(Math.min(cost, 18));
    if (cost > NATIVE_CHAT_WHOLE_REDRAW_STEP_MS && s.reveal.arrivals.length > 0)
      settle(s.reveal.source);
  }, [painted, onReveal, clock, settle]);

  const live = active && (status === "running" || painted !== text);

  useLayoutEffect(() => {
    if (!live) return;
    if (
      typeof document === "undefined" ||
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    )
      return;
    const onVisibility = () => {
      if (document.hidden) settle(st.current.reveal.source);
    };
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotion = () => {
      if (media.matches) settle(st.current.reveal.source);
    };
    document.addEventListener("visibilitychange", onVisibility);
    media.addEventListener("change", onMotion);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      media.removeEventListener("change", onMotion);
    };
  }, [live, settle]);

  useLayoutEffect(
    () => () => {
      cancel();
    },
    [cancel],
  );

  return painted;
}
