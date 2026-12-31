"use client";

import { X } from "lucide-react";
import { useId, useLayoutEffect, useRef, type KeyboardEventHandler, type ReactNode, type RefObject } from "react";
import { IconButton } from "./button";
import { OverlayContainer } from "./overlay-scope";

export type DialogProps = {
  /** Omit when the caller mounts the dialog conditionally. */
  open?: boolean;
  onClose(): void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  headerActions?: ReactNode;
  className?: string;
  size?: "sm" | "default" | "lg" | "drawer";
  busy?: boolean;
  showClose?: boolean;
  closeLabel?: string;
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  dismissOnBackdrop?: boolean;
  initialFocus?: RefObject<HTMLElement | null>;
  returnFocus?: RefObject<HTMLElement | null>;
};

function outside(element: HTMLDialogElement, x: number, y: number) {
  const bounds = element.getBoundingClientRect();
  return x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom;
}

function restoreFocus(dialog: HTMLDialogElement, previous: Element | null, preferred: DialogProps["returnFocus"]) {
  // A deletion may remove the original trigger. Allow the caller to choose
  // another live control immediately before closing the dialog.
  const target = preferred?.current ?? previous;
  if (target?.isConnected && !dialog.contains(target) && "focus" in target && typeof target.focus === "function")
    target.focus({ preventScroll: true });
}

/** Native top layer keeps the enclosing theme, density and focus boundary. */
export function Dialog({
  open = true,
  onClose,
  title,
  description,
  children,
  footer,
  headerActions,
  className,
  size = "default",
  busy = false,
  showClose = true,
  closeLabel = "关闭",
  onKeyDown,
  dismissOnBackdrop = false,
  initialFocus,
  returnFocus,
}: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedOutside = useRef(false);
  const heading = useId();
  const detail = useId();

  useLayoutEffect(() => {
    const element = ref.current;
    if (!open || !element) return;
    const previous = element.ownerDocument.activeElement;
    if (!element.open) element.showModal();
    const first = initialFocus?.current;
    if (first && element.contains(first)) first.focus({ preventScroll: true });
    return () => {
      pressedOutside.current = false;
      if (element.open) element.close();
      restoreFocus(element, previous, returnFocus);
    };
  }, [open, initialFocus, returnFocus]);

  useLayoutEffect(() => {
    if (open && busy) ref.current?.focus({ preventScroll: true });
  }, [busy, open]);

  if (!open) return null;
  return (
    <dialog
      ref={ref}
      data-slot="dialog"
      data-size={size}
      className={className}
      aria-labelledby={heading}
      aria-describedby={description != null ? detail : undefined}
      aria-busy={busy || undefined}
      onKeyDown={onKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onClose={(event) => {
        // A native method="dialog" form may close the modal directly. Ignore
        // events queued by cleanup, including StrictMode's close/reopen cycle.
        const element = event.currentTarget;
        if (event.target === element && !element.open && element.isConnected) onClose();
      }}
      onSubmitCapture={(event) => {
        if (!busy) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        pressedOutside.current = dismissOnBackdrop && !busy && event.button === 0 &&
          event.target === event.currentTarget && outside(event.currentTarget, event.clientX, event.clientY);
      }}
      onPointerCancel={() => { pressedOutside.current = false; }}
      onClick={(event) => {
        const startedOutside = pressedOutside.current;
        pressedOutside.current = false;
        if (startedOutside && dismissOnBackdrop && !busy && event.target === event.currentTarget &&
          outside(event.currentTarget, event.clientX, event.clientY)) onClose();
      }}
    >
      <OverlayContainer.Provider value={ref}>
        <header data-slot="dialog-header">
          <h2 id={heading}>{title}</h2>
          {headerActions && <div data-slot="dialog-actions">{headerActions}</div>}
          {showClose && (
            <IconButton type="button" aria-label={closeLabel} disabled={busy} onClick={onClose}>
              <X aria-hidden />
            </IconButton>
          )}
        </header>
        <div data-slot="dialog-body">
          {description != null && <p id={detail} data-slot="dialog-description">{description}</p>}
          {children}
        </div>
        {footer != null && <footer data-slot="dialog-footer">{footer}</footer>}
      </OverlayContainer.Provider>
    </dialog>
  );
}
