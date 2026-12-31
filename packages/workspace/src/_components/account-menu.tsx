import { IconButton } from "@best/ui/button";
import { Menu } from "@best/ui/menu";
import { LogIn, LogOut, Settings, UserRound } from "lucide-react";
import type { RefObject } from "react";
import type { useWorkspace } from "../_hooks/use-workspace";
import styles from "./workspace.module.css";

type Account = Pick<
  ReturnType<typeof useWorkspace>,
  "username" | "logoutStatus" | "onLogout"
> & { onOverlay(open: boolean): void };

type Props = {
  container: RefObject<HTMLElement | null>;
  onSettings(): void;
  inSettings: boolean;
} & (
  | Account
  | { onLogin(): void }
);

export function AccountMenu(props: Props) {
  const guest = "onLogin" in props;
  const pending = !guest && props.logoutStatus === "pending";
  return (
    <Menu.Root onOpenChange={guest ? undefined : props.onOverlay}>
      <Menu.Trigger
        className={styles.action + " " + styles.accountTrigger}
        render={<IconButton aria-label={guest ? "账号菜单" : "当前账号：" + props.username} />}
        aria-current={props.inSettings ? "page" : undefined}
      >
        {guest ? (
          <span className={styles.avatar + " " + styles.placeholder} aria-hidden>
            <UserRound size={18} />
          </span>
        ) : (
          <bdi className={styles.avatar}>{Array.from(props.username)[0]}</bdi>
        )}
      </Menu.Trigger>
      <Menu.Content container={props.container}
        positioner={{ className: styles.accountPosition, side: "right", align: "end", sideOffset: 10 }}
        className={styles.account} aria-label="账号"
      >
        {!guest && <bdi>{props.username}</bdi>}
        <Menu.Item
          onClick={props.onSettings}
          aria-keyshortcuts="Meta+, Control+,"
          aria-current={props.inSettings ? "page" : undefined}
          disabled={pending}
          closeOnClick
        >
          <Settings size={16} aria-hidden />
          设置
        </Menu.Item>
        {guest ? (
          <Menu.Item onClick={props.onLogin} closeOnClick>
            <LogIn size={16} aria-hidden />
            登录
          </Menu.Item>
        ) : (
          <>
            {props.logoutStatus === "failed" && (
              <p role="alert">退出失败，请重试。</p>
            )}
            <Menu.Item onClick={props.onLogout} disabled={pending} closeOnClick={false}>
              <LogOut size={16} aria-hidden />
              {pending ? "正在退出…" : "退出登录"}
            </Menu.Item>
          </>
        )}
      </Menu.Content>
    </Menu.Root>
  );
}
