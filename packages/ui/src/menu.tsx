"use client";

import { ContextMenu as BaseContextMenu } from "@base-ui/react/context-menu";
import { Menu as BaseMenu } from "@base-ui/react/menu";
import type { ComponentPropsWithRef } from "react";
import { useOverlayPortal } from "./overlay-scope";

type PortalProps = ComponentPropsWithRef<typeof BaseMenu.Portal>;
type PositionerProps = ComponentPropsWithRef<typeof BaseMenu.Positioner>;
type PopupProps = ComponentPropsWithRef<typeof BaseMenu.Popup>;

function Portal(props: PortalProps) {
  const scope = useOverlayPortal();
  return <BaseMenu.Portal {...scope} {...props} container={props.container ?? scope.container} />;
}

function Positioner(props: PositionerProps) {
  return (
    <BaseMenu.Positioner
      data-ev-positioner="menu"
      positionMethod="fixed"
      collisionPadding={8}
      sideOffset={6}
      {...props}
    />
  );
}

function Popup(props: PopupProps) {
  return <BaseMenu.Popup data-ev-popup="menu" {...props} />;
}

function Item({ tone, ...props }: ComponentPropsWithRef<typeof BaseMenu.Item> & { tone?: "danger" }) {
  return <BaseMenu.Item data-tone={tone} {...props} />;
}

function Separator(props: ComponentPropsWithRef<typeof BaseMenu.Separator>) {
  return <BaseMenu.Separator data-ev-separator="" {...props} />;
}

type ContentProps = PopupProps & {
  container?: PortalProps["container"];
  positioner?: Omit<PositionerProps, "children">;
};

function Content({ container, positioner, ...props }: ContentProps) {
  return (
    <Portal container={container}>
      <Positioner align="start" {...positioner}>
        <Popup {...props} />
      </Positioner>
    </Portal>
  );
}

// Reuse Base UI's roving focus, typeahead, radio groups, submenus and handles.
export const Menu = { ...BaseMenu, Portal, Positioner, Popup, Item, Separator, Content };

// Context menus share the surface and item states but keep pointer anchoring.
export const ContextMenu = { ...BaseContextMenu, Portal, Popup, Item, Separator };
