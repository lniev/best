import { Button, IconButton } from "@best/ui/button";
import { ArrowDown, ArrowUp, ListOrdered, PinOff, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { PluginCatalogSnapshot } from "@best/contracts";
import {
  movePin,
  pluginRef,
  visiblePins,
} from "../../_hooks/use-workspace-plugin-catalog";
import type { PluginManagement } from "../plugins/plugin-management";
import { PluginIcon } from "../plugins/plugin-icon";
import styles from "./plugins.module.css";

type Props = {
  plugins: PluginManagement;
  current?: string;
  onOverlay(open: boolean): void;
  mobile: boolean;
};

export function PluginNavigation({
  plugins,
  current,
  onOverlay,
  mobile,
}: Props) {
  const { data, busy, error } = plugins;
  const loaded = !!data;
  const pins = data ? visiblePins(data) : [];
  const drag = useRef<{ data: PluginCatalogSnapshot; id: string } | null>(null);
  const [over, setOver] = useState<string>();
  const [editing, setEditing] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [feedback, setFeedback] = useState("");
  useLayoutEffect(() => {
    if (!editing || !loaded || !dialog.current) return;
    onOverlay(true);
    dialog.current.showModal();
    return () => onOverlay(false);
  }, [editing, onOverlay, loaded]);
  function close() {
    dialog.current?.close();
    setEditing(false);
    button.current?.focus();
  }
  async function move(
    snapshot: PluginCatalogSnapshot,
    id: string,
    target: string,
  ) {
    const ids = movePin(snapshot, id, target);
    if (!ids || busy) return;
    if (snapshot.catalogVersion !== data?.catalogVersion) {
      setFeedback("目录已变化，请重新排序。");
      setEditing(true);
      return;
    }
    setFeedback("");
    const ok = await plugins.reorder(ids, snapshot.pinsVersion);
    setFeedback(ok ? "已更新固定顺序。" : "未能更新顺序，请核对插件目录。");
    if (!ok && !editing) {
      setEditing(true);
    }
  }
  function end() {
    drag.current = null;
    setOver(undefined);
  }
  if (!data || (!pins.length && !editing)) return null;
  return (
    <>
      {!mobile && (
        <div className={styles.pins} aria-label="固定应用" role="group">
          {pins.map((item) => {
            const id = item.installationId;
            return (
              <IconButton
                key={id}
                type="button"
                aria-label={item.name}
                title={item.name + " · 拖动排序"}
                aria-current={id === current ? "page" : undefined}
                draggable={!busy}
                data-over={over === id}
                onDragStart={(event) => {
                  drag.current = { data, id };
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", "");
                }}
                onDragOver={(event) => {
                  if (!drag.current) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setOver(id);
                }}
                onDragEnd={end}
                onDrop={(event) => {
                  event.preventDefault();
                  const source = drag.current;
                  end();
                  if (source) void move(source.data, source.id, id);
                }}
                onClick={(event) =>
                  plugins.open(pluginRef(item), event.currentTarget)
                }
              >
                <PluginIcon icon={item.icon} />
              </IconButton>
            );
          })}
        </div>
      )}
      <IconButton
        className={styles.manage}
        type="button"
        aria-label="固定应用与排序"
        title="固定应用与排序"
        aria-haspopup="dialog"
        ref={button}
        onClick={() => {
          setEditing(true);
        }}
      >
        <ListOrdered size={18} aria-hidden />
      </IconButton>
      {!editing && (
        <span className={styles.feedback} role="status">
          {feedback}
        </span>
      )}
      {editing && (
        <dialog
          ref={dialog}
          aria-label="固定应用与排序"
          data-slot="dialog"
          className={styles.drawer}
          onCancel={(event) => {
            event.preventDefault();
            close();
          }}
        >
          <header data-slot="dialog-header">
            <h2>固定应用</h2>
            <IconButton type="button" aria-label="关闭固定应用" onClick={close}>
              <X aria-hidden />
            </IconButton>
          </header>
          <div data-slot="dialog-body">
          <p data-slot="dialog-description">取消固定后仍可在扩展中心打开。</p>
          {pins.map((item, index) => (
            <div className={styles.row} key={item.installationId}>
              <Button variant="ghost"
                type="button"
                aria-current={
                  item.installationId === current ? "page" : undefined
                }
                onClick={() => {
                  const trigger = button.current;
                  if (!trigger || !dialog.current?.open) return;
                  close();
                  // The next viewport mounts in this same React commit.
                  // Clearing the overlay only in layout cleanup is too late.
                  onOverlay(false);
                  if (trigger === button.current && trigger.isConnected)
                    plugins.open(pluginRef(item), trigger);
                }}
              >
                <PluginIcon icon={item.icon} />
                <bdi>{item.name}</bdi>
              </Button>
              {([-1, 1] as const).map((delta) => {
                const target = pins[index + delta];
                const label = delta === -1 ? "上移" : "下移";
                const Icon = delta === -1 ? ArrowUp : ArrowDown;
                return (
                  <IconButton
                    type="button"
                    key={delta}
                    title={label}
                    aria-label={label + item.name}
                    aria-disabled={busy || !target}
                    onClick={() => {
                      if (target && !busy)
                        void move(
                          data,
                          item.installationId,
                          target.installationId,
                        );
                    }}
                  >
                    <Icon aria-hidden />
                  </IconButton>
                );
              })}
              <IconButton
                type="button"
                title="取消固定"
                aria-label={"取消固定" + item.name}
                disabled={busy}
                onClick={async () => {
                  const ok = await plugins.setPinned(
                    pluginRef(item),
                    false,
                    data.pinsVersion,
                  );
                  if (ok) {
                    setFeedback("已取消固定。");
                    dialog.current?.querySelector("button")?.focus();
                  }
                }}
              >
                <PinOff aria-hidden />
              </IconButton>
            </div>
          ))}
          {!pins.length && <p>暂无可用的固定应用</p>}
          <p role={error ? "alert" : "status"}>{error || feedback}</p>
          </div>
        </dialog>
      )}
    </>
  );
}
