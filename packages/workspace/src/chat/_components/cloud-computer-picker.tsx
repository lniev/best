import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, Cloud, Globe, Monitor, RefreshCw, X } from "lucide-react";
import { Button, IconButton } from "@best/ui/button";
import { Popover } from "@best/ui/popover";
import type { CloudComputerDevice } from "@best/contracts";
import { useWorkspaceApi } from "../../api";
import { FeedbackState } from "../../_components/feedback";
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

function deviceType(kind: CloudComputerDevice["kind"]) {
  if (kind === "isolated") return { icon: Cloud, label: "独立浏览器" };
  if (kind === "browser") return { icon: Globe, label: "内置浏览器" };
  return { icon: Monitor, label: "电脑" };
}

function moveDevice(event: KeyboardEvent<HTMLDivElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      !["Home", "End", "ArrowDown", "ArrowUp"].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-device]:enabled"));
  if (!buttons.length) return;
  const current = buttons.findIndex(item => item === event.target);
  const index =
    event.key === "Home" ? 0 :
    event.key === "End" ? buttons.length - 1 :
    event.key === "ArrowDown" ? (current + 1) % buttons.length :
    current <= 0 ? buttons.length - 1 : current - 1;
  event.preventDefault();
  event.stopPropagation();
  buttons[index].focus();
}

export function CloudComputerPicker(props: CloudComputerPickerProps) {
  return <DevicePicker key={props.owner} {...props} />;
}

function DevicePicker({ available, busy, selected, onSelect }: CloudComputerPickerProps) {
  const { api } = useWorkspaceApi();
  const anchor = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | undefined>(undefined);
  const [pane, setPane] = useState<Element>();
  const [open, setOpen] = useState<ListState>();
  const [transfer, setTransfer] = useState(false);
  const disabled = !available || busy;
  const current = !!open && !disabled;
  if (open && disabled) setOpen(undefined);

  function stop() {
    request.current?.abort();
    request.current = undefined;
  }

  function close() {
    stop();
    setOpen(undefined);
  }

  function load() {
    if (disabled || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setTransfer(false);
    setPane(anchor.current?.closest("[data-model-pane]") ?? undefined);
    setOpen({ kind: "loading" });
    void api.listComputerDevices({ signal: controller.signal }).then(
      result => {
        if (controller.signal.aborted || request.current !== controller) return;
        request.current = undefined;
        setOpen({
          kind: "ready",
          devices: result.list.map(({ id, name, kind }) => ({ id, name, kind })),
        });
      },
      () => {
        if (controller.signal.aborted || request.current !== controller) return;
        request.current = undefined;
        setOpen({ kind: "failed" });
      },
    );
  }

  // A hidden, replaced or busy chat owns no request and can never reuse
  // a previous device response. The fetch starts only on an explicit open.
  useLayoutEffect(() => {
    if (!current) return;
    window.addEventListener("pagehide", close);
    window.addEventListener("blur", close);
    return () => {
      stop();
      window.removeEventListener("pagehide", close);
      window.removeEventListener("blur", close);
    };
  }, [current]);

  return (
    <div className={styles.anchor} ref={anchor}>
      <Popover.Root open={current} onOpenChange={next => next ? load() : close()}>
        <Popover.Trigger
          render={<IconButton type="button" aria-label={selected ? "操作电脑：" + selected.name : "操作电脑"} />}
          disabled={disabled}
          title="操作浏览器或电脑"
        >
          <Monitor aria-hidden />
        </Popover.Trigger>
        <Popover.Content
          container={anchor}
          positioner={{
            anchor: () => anchor.current?.closest("[data-chat-composer]") ?? anchor.current,
            side: "top", align: "end", collisionBoundary: pane,
          }}
          initialFocus={closeButton}
          finalFocus={!transfer}
          className={styles.popover}
          aria-label="操作电脑"
          data-computer-popup=""
          onKeyDown={moveDevice}
        >
          <header className={styles.head}>
            <Popover.Title>浏览器与电脑</Popover.Title>
            <IconButton type="button" ref={closeButton} title="关闭" aria-label="关闭操作电脑选择" onClick={close}>
              <X aria-hidden />
            </IconButton>
          </header>
          <div className={styles.content}>
            <p className={styles.note}>
              仅本条消息使用。内置浏览器沿用桌面登录状态，独立浏览器使用临时会话。
              页面内容可能发给模型，截图随对话保留。清除电脑操作记录不会删除聊天中的截图。
            </p>
            {open?.kind === "loading" && <FeedbackState compact tone="loading" title="正在加载可用电脑…" />}
            {open?.kind === "failed" && (
              <FeedbackState compact tone="error" title="暂时无法加载电脑列表。" actions={
                <Button type="button" variant="outline" onClick={() => {
                  closeButton.current?.focus({ preventScroll: true });
                  load();
                }}>
                  <RefreshCw aria-hidden />重新加载
                </Button>
              } />
            )}
            {open?.kind === "ready" && (open.devices.length ? (
              <ul className={styles.list} aria-label="可用的浏览器与电脑">
                {open.devices.map(device => {
                  const { icon: Icon, label } = deviceType(device.kind);
                  const chosen = selected?.id === device.id;
                  return (
                    <li key={device.id}>
                      <Button variant="ghost" type="button" title={device.name} data-device=""
                        aria-pressed={chosen} aria-label={device.name} aria-description={label}
                        disabled={!current}
                        onClick={() => {
                          if (!current) return;
                          setTransfer(true);
                          close();
                          onSelect(device);
                        }}>
                        <Icon aria-hidden />
                        <span><bdi>{device.name}</bdi><small>{label}</small></span>
                        {chosen && <Check aria-hidden />}
                      </Button>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <FeedbackState compact tone="empty" title="暂无可用设备"
                description="在桌面端打开网页，点击地址栏旁的云朵共享浏览器。也可在设置中启用电脑操作。" />
            ))}
          </div>
        </Popover.Content>
      </Popover.Root>
    </div>
  );
}

export function SelectedComputer({ device, onRemove }: { device: CloudComputerDevice; onRemove(): void }) {
  const { icon: Icon } = deviceType(device.kind);
  return (
    <Button type="button" variant="outline" className={styles.selected}
      title={device.name} aria-label={"移除操作电脑：" + device.name} onClick={onRemove}>
      <Icon aria-hidden />
      <bdi>{device.name}</bdi>
      <X aria-hidden />
    </Button>
  );
}
