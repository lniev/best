import type { LocalTask } from "@best/contracts";
import { Eye, ShieldAlert, ShieldCheck } from "lucide-react";

export type Permission = NonNullable<LocalTask["permission"]>;

// Adapted from Orca 1.4.214 native-chat-permission-mode-labels.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). Menu and slash commands share labels.
export const modes = ["read-only", "workspace-write", "full-access"] as const;
export const permissionLabels = {
  "read-only": { label: "只读", icon: Eye },
  "workspace-write": { label: "默认权限", icon: ShieldCheck },
  "full-access": { label: "完全访问", icon: ShieldAlert },
} satisfies Record<Permission, { label: string; icon: typeof Eye }>;

export function permissionDescription(mode: Permission): string {
  switch (mode) {
    case "read-only":
      return "允许读取，禁止修改项目文件";
    case "workspace-write":
      return "允许常规读取，敏感操作需要确认";
    case "full-access":
      return "在本项目中记住当前 Agent，可执行命令、修改项目外文件和联网";
    default:
      return "";
  }
}
