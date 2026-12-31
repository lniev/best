import { Button } from "@best/ui/button";
import { Menu } from "@best/ui/menu";
import { Check, ChevronDown, RotateCcw } from "lucide-react";
import { useId, useRef } from "react";
import {
  modes,
  permissionDescription,
  permissionLabels,
  type Permission,
} from "./permission-options";
import styles from "./permission-menu.module.css";

type GrantSummary = {
  grant?: { tools: readonly string[] };
  busy: boolean;
  clear(): void;
  projectPermissions?: readonly { id: string; label: string }[];
  projectBusy?: boolean;
  forget?(id: string): void;
};

// Adapted from Orca 1.4.214 NativeChatPermissionModePicker.tsx and
// PermissionChoiceRadioItem.tsx (MIT, desktop/third-party/orca-LICENSE.txt).
// The picker selects the next mode. Only the native window can grant it.
export function PermissionMenu({
  value,
  select,
  disabled,
  side,
  busy,
  grant,
  clear,
  projectPermissions,
  density = "compact",
  projectBusy = false,
  forget,
}: GrantSummary & {
  value: Permission;
  select(mode: Permission): void;
  disabled: boolean;
  side?: boolean;
  density?: "compact" | "inherit";
}) {
  const container = useRef<HTMLDivElement>(null);
  const id = useId();
  const title = side ? "侧边聊天执行权限" : "查看执行权限";
  const { label, icon: Icon } = permissionLabels[value];
  const authorized = grant?.tools;
  const hint =
    value === "full-access"
      ? "本项目的此 Agent 在主聊天和侧边聊天中共用，重启后保留。切回默认权限或只读即可撤销。"
      : busy
        ? "更改仅对下一条消息生效。"
        : undefined;
  return (
    <div className={styles.control} ref={container} data-density={density === "inherit" ? undefined : density}>
      <Menu.Root>
        <Menu.Trigger
          render={<Button variant="ghost" type="button" />}
          aria-label={title}
          title={label + (hint ? " · " + hint : "")}
          data-permission={value}
          disabled={disabled}
          className={styles.trigger}
        >
          <Icon aria-hidden />
          <span>{label}</span>
          <ChevronDown aria-hidden />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner
            anchor={() =>
              container.current?.closest("[data-chat-composer]") ?? container.current
            }
            positionMethod="fixed"
            side="top"
            align="start"
            sideOffset={8}
          >
            <Menu.Popup className={styles.menu} data-density={density === "inherit" ? undefined : density} aria-label="执行权限">
              <Menu.RadioGroup value={value} onValueChange={next => { if (!disabled && next !== value) select(next); }}>
                {modes.map((mode) => {
                  const { icon: ModeIcon, label: name } =
                    permissionLabels[mode];
                  return (
                    <Menu.RadioItem
                      key={mode}
                      value={mode}
                      data-mode={mode}
                      className={styles.row}
                      aria-label={name}
                      aria-describedby={id + mode}
                      disabled={disabled}
                      closeOnClick
                    >
                      <ModeIcon aria-hidden />
                      <span>
                        {name}
                        <small id={id + mode}>
                          {permissionDescription(mode)}
                        </small>
                      </span>
                      <Menu.RadioItemIndicator>
                        <Check aria-hidden />
                      </Menu.RadioItemIndicator>
                    </Menu.RadioItem>
                  );
                })}
              </Menu.RadioGroup>
              {hint && <p>{hint}</p>}
              {!!authorized?.length && (
                <>
                  <Menu.Separator />
                  <p>
                    本会话已允许　<bdi>{authorized.join("、")}</bdi>
                  </p>
                  <Menu.Item
                    className={styles.row}
                    disabled={disabled || busy}
                    onClick={() => { if (!disabled && !busy) clear(); }}
                    aria-label="清除本会话授权"
                    title={busy ? "任务结束后可清除授权" : undefined}
                  >
                    <RotateCcw aria-hidden />
                    清除本会话授权
                  </Menu.Item>
                </>
              )}
              {!!projectPermissions?.length && (
                <>
                  <Menu.Separator />
                  <p>本项目已记住的工具</p>
                  {projectPermissions.map((item) => (
                    <Menu.Group key={item.id} className={styles.group}>
                      <span>{item.label}</span>
                      <Menu.Item
                        className={styles.revoke}
                        disabled={disabled || busy || projectBusy || !forget}
                        onClick={() => {
                          if (disabled || busy || projectBusy || !forget) return;
                          forget(item.id);
                        }}
                        aria-label={`撤销 ${item.label}`}
                        title={
                          projectBusy
                            ? "项目内有任务进行中，结束后可撤销"
                            : busy
                              ? "任务结束后可撤销"
                              : undefined
                        }
                      >
                        撤销
                      </Menu.Item>
                    </Menu.Group>
                  ))}
                </>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
}
