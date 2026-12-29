// Frame cadence and reveal consumption adapted from Orca
// src/renderer/src/components/native-chat/markdown/use-native-chat-paced-text.ts
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.
// The scheduler (src/shared/native-chat/transcript/row-content/native-chat-reveal-scheduler.ts)
// and reveal (src/shared/native-chat/transcript/row-content/native-chat-text-reveal.ts)
// are provided by stream-clock.ts and stream-reveal.ts.
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createNativeChatRevealScheduler, documentInputPending } from "./stream-clock";
import { advance, arrive, prefix, settled, type Reveal } from "./stream-reveal";

const sharedFrames = createNativeChatRevealScheduler(8, 0.4, documentInputPending);

type State = {
  reveal: Reveal;
  frame?: number;
  started?: number;
  paused: boolean;
};

function initialText(text: string) {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

/**
 * Mounted only for the visible, running tail, keyed by its part ID. Changing
 * the tail or ending a turn unmounts the clock and renders the real answer.
 */
export function useStreamReveal(text: string, onReveal?: () => void): string {
  const [clock] = useState(sharedFrames);
  const [painted, setPainted] = useState(() => initialText(text));
  const state = useRef<State>({ reveal: settled(painted), paused: false });

  const cancel = useCallback(() => {
    const current = state.current;
    if (current.frame !== undefined) clock.cancel(current.frame);
    current.frame = undefined;
    current.started = undefined;
  }, [clock]);

  const arm = useCallback(function requestNext() {
    const current = state.current;
    if (current.frame !== undefined || !current.reveal.arrivals.length) return;
    current.frame = clock.request(() => {
      current.frame = undefined;
      const now = clock.now();
      const previous = current.reveal;
      const next = advance(previous, now);
      current.reveal = next;
      if (next.shown !== previous.shown) {
        current.started = now;
        setPainted(prefix(next));
      }
      if (next.arrivals.length) requestNext();
    });
  }, [clock]);

  useLayoutEffect(() => {
    const current = state.current;
    if (
      typeof document === "undefined" ||
      typeof window === "undefined" ||
      typeof window.requestAnimationFrame !== "function" ||
      typeof window.matchMedia !== "function"
    ) {
      current.paused = true;
      return cancel;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => {
      current.paused = document.hidden || media.matches;
      if (!current.paused) return;
      cancel();
      current.reveal = settled(current.reveal.source);
      setPainted(initialText(current.reveal.source));
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    media.addEventListener("change", sync);
    return () => {
      cancel();
      document.removeEventListener("visibilitychange", sync);
      media.removeEventListener("change", sync);
    };
  }, [cancel]);

  useLayoutEffect(() => {
    const current = state.current;
    const next = arrive(current.reveal, text, clock.now(), current.paused);
    current.reveal = next;
    if (next.arrivals.length) {
      arm();
    } else {
      cancel();
      setPainted(initialText(prefix(next)));
    }
  }, [text, clock, arm, cancel]);

  useLayoutEffect(() => {
    const current = state.current;
    const started = current.started;
    current.started = undefined;
    onReveal?.();
    if (started !== undefined) clock.stepCost(clock.now() - started);
  }, [painted, onReveal, clock]);

  return painted;
}
