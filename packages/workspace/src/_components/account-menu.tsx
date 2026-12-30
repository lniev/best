import { Menu } from "@base-ui/react/menu";
import { LogIn, LogOut, UserRound } from "lucide-react";
import type { RefObject } from "react";
import type { useWorkspace } from "../_hooks/use-workspace";
import styles from "./workspace.module.css";

type Account = Pick<
  ReturnType<typeof useWorkspace>,
  "username" | "logoutStatus" | "onLogout"
> & { onOverlay(open: boolean): void };

type Props = { container: RefObject<HTMLElement | null> } & (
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
        aria-label={guest ? "账号菜单" : "当前账号：" + props.username}
      >
        {guest ? (
          <span className={styles.avatar + " " + styles.placeholder} aria-hidden>
            <UserRound size={18} />
          </span>
        ) : (
          <bdi className={styles.avatar}>{Array.from(props.username)[0]}</bdi>
        )}
      </Menu.Trigger>
      <Menu.Portal container={props.container} className="contents">
        <Menu.Positioner
          className={styles.accountPosition}
          side="right"
          align="end"
          sideOffset={10}
          collisionPadding={8}
        >
          <Menu.Popup className={styles.account} aria-label="账号">
            {guest ? (
              <Menu.Item onClick={props.onLogin} closeOnClick>
                <LogIn size={16} aria-hidden />
                登录
              </Menu.Item>
            ) : (
              <>
                <bdi>{props.username}</bdi>
                {props.logoutStatus === "failed" && (
                  <p role="alert">退出失败，请重试。</p>
                )}
                <Menu.Item onClick={props.onLogout} disabled={pending} closeOnClick={false}>
                  <LogOut size={16} aria-hidden />
                  {pending ? "正在退出…" : "退出登录"}
                </Menu.Item>
              </>
            )}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
