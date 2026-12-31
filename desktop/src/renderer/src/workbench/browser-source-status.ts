import type { SidebarBrowserState } from "@best/desktop-sdk";

type Source = NonNullable<SidebarBrowserState["cookieSources"]>[number];

export function browserSourceReason(reason: NonNullable<Source["unavailable"]>): string {
  switch (reason) {
    case "permission-denied":
      return "没有读取权限";
    case "no-profile":
      return "未找到可用配置";
    case "read-failed":
      return "读取配置失败";
  }
}
