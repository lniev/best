"use client";

import { Popover as BasePopover } from "@base-ui/react/popover";
import type { ComponentPropsWithRef } from "react";
import { useOverlayPortal } from "./overlay-scope";

type PortalProps = ComponentPropsWithRef<typeof BasePopover.Portal>;
type PositionerProps = ComponentPropsWithRef<typeof BasePopover.Positioner>;
type PopupProps = ComponentPropsWithRef<typeof BasePopover.Popup>;

function Portal(props: PortalProps) {
  const scope = useOverlayPortal();
  return <BasePopover.Portal {...scope} {...props} container={props.container ?? scope.container} />;
}

function Positioner(props: PositionerProps) {
  return (
    <BasePopover.Positioner
      data-ev-positioner="popover"
      positionMethod="fixed"
      collisionPadding={8}
      sideOffset={6}
      {...props}
    />
  );
}

function Popup(props: PopupProps) {
  return <BasePopover.Popup data-ev-popup="popover" {...props} />;
}

type ContentProps = PopupProps & {
  container?: PortalProps["container"];
  positioner?: Omit<PositionerProps, "children">;
};

function Content({ container, positioner, ...props }: ContentProps) {
  return (
    <Portal container={container}>
      <Positioner {...positioner}>
        <Popup {...props} />
      </Positioner>
    </Portal>
  );
}

export const Popover = { ...BasePopover, Portal, Positioner, Popup, Content };
