"use client";

import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import { useId, useState, type ReactElement } from "react";
import { useOverlayPortal } from "./overlay-scope";

export function Tooltip({
  label, children, side = "top",
}: {
  label: string;
  children: ReactElement;
  side?: "top" | "bottom" | "left" | "right";
}) {
  const scope = useOverlayPortal();
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <BaseTooltip.Root onOpenChange={setOpen}>
      <BaseTooltip.Trigger render={children} delay={400} aria-describedby={open ? id : undefined} />
      <BaseTooltip.Portal {...scope}>
        <BaseTooltip.Positioner data-ev-positioner="tooltip" positionMethod="fixed"
          side={side} sideOffset={6} collisionPadding={8}>
          <BaseTooltip.Popup id={id} role="tooltip" data-ev-popup="tooltip">{label}</BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
