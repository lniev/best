"use client";

import { useCallback, type RefObject } from "react";
import { useMessageScroller } from "@best/ui/message-scroller";
import { TurnRail, type RailTurn } from "./turn-rail";

export function ScrollerTurnRail({
  turns,
  viewport,
  active,
  scope,
}: {
  turns: readonly RailTurn[];
  viewport: RefObject<HTMLDivElement | null>;
  active: boolean;
  scope?: string;
}) {
  const scroller = useMessageScroller();
  const jump = useCallback(
    (id: string) => {
      scroller.scrollToMessage(id, {
        align: "start",
        scrollMargin: 14,
        behavior: "instant",
      });
    },
    [scroller],
  );
  return (
    <TurnRail
      turns={turns}
      viewport={viewport}
      active={active}
      scope={scope}
      onJump={jump}
    />
  );
}
