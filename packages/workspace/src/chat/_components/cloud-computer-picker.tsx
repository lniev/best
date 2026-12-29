import { useId, useLayoutEffect, useRef, useState } from "react";
import { Monitor, Globe, Cloud, RefreshCw, X } from "lucide-react";
import type { CloudComputerDevice } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import styles from "./cloud-computer-picker.module.css";

export type CloudComputerPickerProps = {
  owner: string;
  available: boolean;
  busy: boolean;
  selected?: CloudComputerDevice;
  onSelect(device: CloudComputerDevice): void;
};

type ListState =
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "ready"; devices: CloudComputerDevice[] };

export function CloudComputerPicker({
  owner,
  available,
  busy,
  selected,
  onSelect,
}: CloudComputerPickerProps) {
  const { api } = useWorkspaceApi();
  const title = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  // A new open, retry, owner or send aborts and replaces the active request.
  // Late responses from an older controller never fill the popover or replace
  // a newer list.
  const request = useRef<AbortController | undefined>(undefined);
  const [open, setOpen] = useState<ListState>();
  const current = !!open && available && !busy;

  function stop() {
    request.current?.abort();
    request.current = undefined;
  }

  function close(focus: boolean) {
    stop();
    setOpen(undefined);
    if (focus) trigger.current?.focus({ preventScroll: true });
  }

  function load() {
    stop();
    const controller = new AbortController();
    request.current = controller;
    setOpen({ kind: "loading" });
    void api.listComputerDevices({ signal: controller.signal }).then(
      (result) => {
        if (controller.signal.aborted || request.current !== controller) return;
        request.current = undefined;
        setOpen({
          kind: "ready",
          devices: result.list.map(({ id, name, kind }) => ({
            id,
            name,
            kind,
          })),
        });
      },
      () => {
        if (controller.signal.aborted || request.current !== controller) return;
        request.current = undefined;
        setOpen({ kind: "failed" });
      },
    );
  }

  // Route, draft-slot, identity and availability changes release any in-flight
  // request. The component remounts (keyed by the parent), so cleanup only
  // aborts without touching state.
  useLayoutEffect(() => {
    return () => {
      request.current?.abort();
      request.current = undefined;
    };
  }, [owner]);

  useLayoutEffect(() => {
    if (!current) return;
    function dismiss(event: Event) {
      const target = event.target as Node | null;
      if (
        target &&
        (popover.current?.contains(target) || trigger.current?.contains(target))
      )
        return;
      close(false);
    }
    function key(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }
    window.document?.addEventListener("pointerdown", dismiss);
    window.document?.addEventListener("focusin", dismiss);
    window.document?.addEventListener("keydown", key, true);
    window.addEventListener("pagehide", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      window.document?.removeEventListener("pointerdown", dismiss);
      window.document?.removeEventListener("focusin", dismiss);
      window.document?.removeEventListener("keydown", key, true);
      window.removeEventListener("pagehide", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [current, available, busy]);

  function toggle() {
    if (current) {
      close(true);
      return;
    }
    if (!available || busy) return;
    load();
  }

  const state = current ? open : undefined;

  return (
    <div className={styles.anchor}>
      <button
        ref={trigger}
        type="button"
        className={styles.trigger}
        aria-label={selected ? `操作电脑：${selected.name}` : "操作电脑"}
        title="操作浏览器或电脑"
        aria-haspopup="dialog"
        aria-expanded={current}
        aria-controls={current ? title : undefined}
        onClick={toggle}
      >
        <Monitor aria-hidden />
      </button>
      {current && state && (
        <div
          ref={popover}
          id={title}
          data-computer-popup=""
          role="dialog"
          aria-label="操作电脑"
          aria-modal="false"
          className={styles.popover}
          tabIndex={-1}
        >
          <div className={styles.head}>
            <h2>浏览器与电脑</h2>
            <button
              type="button"
              aria-label="关闭操作电脑选择"
              title="关闭"
              onClick={() => close(true)}
            >
              <X aria-hidden />
            </button>
          </div>
          <p className={styles.note}>
            仅本条消息。内置浏览器用桌面登录状态，独立浏览器用临时会话。页面内容可能发给模型，工具返回的截图随对话保留；清除“电脑操作”最近记录不会删除聊天中的截图。
          </p>
          {state.kind === "loading" && (
            <p className={styles.status} role="status">
              正在加载可用电脑…
            </p>
          )}
          {state.kind === "failed" && (
            <p className={styles.status} role="alert">
              暂时无法加载电脑列表。
              <button type="button" onClick={load}>
                <RefreshCw aria-hidden />
                重新加载
              </button>
            </p>
          )}
          {state.kind === "ready" && !state.devices.length && (
            <p className={styles.status}>
              暂无可用设备。在桌面端打开网页，点击地址栏旁的云朵共享浏览器。也可在设置中启用电脑操作。
            </p>
          )}
          {state.kind === "ready" && !!state.devices.length && (
            <ul className={styles.list} aria-label="可用的浏览器与电脑">
              {state.devices.map((device) => (
                <li key={device.id}>
                  <button
                    type="button"
                    aria-pressed={selected?.id === device.id}
                    title={device.name}
                    onClick={() => {
                      stop();
                      setOpen(undefined);
                      onSelect(device);
                      trigger.current?.focus({ preventScroll: true });
                    }}
                  >
                    {device.kind === "isolated" ? (
                      <Cloud aria-hidden />
                    ) : device.kind === "browser" ? (
                      <Globe aria-hidden />
                    ) : (
                      <Monitor aria-hidden />
                    )}
                    <bdi>{device.name}</bdi>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export function SelectedComputer({
  device,
  onRemove,
}: {
  device: CloudComputerDevice;
  onRemove(): void;
}) {
  return (
    <button
      type="button"
      className={styles.selected}
      title={device.name}
      aria-label={`移除操作电脑：${device.name}`}
      onClick={onRemove}
    >
      <Monitor aria-hidden />
      <bdi>{device.name}</bdi>
      <X aria-hidden />
    </button>
  );
}
