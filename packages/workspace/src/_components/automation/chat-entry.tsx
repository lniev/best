import { createContext } from "react";

export const SubscriptionChat = createContext<((instruction: string) => void) | null>(null);

// 仅明确要安排推送的原始用户输入转为草稿。普通问题、代码及引用仍由原会话处理。
export function subscriptionIntent(input: string): string | null {
  const text = input.trim();
  if (!text || text.length > 6000 || text.includes("\n")) return null;
  const command = text.match(/^\/(?:订阅|subscribe)(?:\s+(.+))?$/i);
  if (command) return command[1]?.trim() ?? "";
  if (/[?？]$|怎么|如何|能否|不要|取消|删除|暂停|接口|功能|数据库|页面|系统设计/.test(text))
    return null;
  const request = text.replace(/^(?:请|麻烦)?(?:帮我|给我|替我)?/, "");
  if (
    /^(?:新增|创建|新建|修改|更新|调整|更改).{0,18}订阅|^订阅[：:，,\s]|^把.{1,50}订阅.{0,12}(?:改|调|更新)/u.test(
      request,
    )
  )
    return text;
  if (
    /^(?:从明天起|从今天起|从现在起)?(?:每天|每日|每个?工作日|每周|每星期).{0,42}(?:推送|提醒我|发给我|给我发|为我写|给我写)/u.test(
      request,
    )
  )
    return text;
  return null;
}
