import type { SidebarBrowserState } from "@best/desktop-sdk";

type Summary = NonNullable<SidebarBrowserState["cookieImportResult"]>;
export type CookieConfirmation = { id: string; sites: string[] };

export function cookieImportFeedback(summary: Summary) {
  const skipped = summary.skippedCookies ? `，跳过 ${summary.skippedCookies} 个` : "";
  return `已导入 ${summary.importedCookies} 个 Cookie${skipped}`;
}

export function refreshFeedback(summary?: Summary) {
  const refresh = summary?.refresh;
  if (!refresh || !summary) return { ok: false, text: "未收到刷新结果，请重新检查。" };
  const { refreshedSites, failedSites, missingSites, keptChangedSites, upToDateSites, confirmationId } = refresh;
  const details: string[] = [];
  if (refreshedSites.length) details.push(`已刷新 ${refreshedSites.length} 个网站`);
  if (failedSites.length) details.push(`${failedSites.length} 个网站未完整写入`);
  if (missingSites.length) details.push(`${missingSites.length} 个网站的来源记录缺失，保留本地数据`);
  if (keptChangedSites.length) details.push(`已保留 ${keptChangedSites.length} 个本地更改的网站`);
  if (summary.skippedCookies) details.push(`跳过 ${summary.skippedCookies} 个 Cookie`);
  if (summary.warnings.length && !summary.skippedCookies) details.push("部分数据未能处理");
  if (!details.length && upToDateSites.length) details.push("已是最新");
  return {
    ok: details.length > 0 && !failedSites.length && !missingSites.length && !summary.warnings.length && !summary.skippedCookies,
    text: details.join("；") || "没有可确认的刷新结果。",
    confirmation: confirmationId && keptChangedSites.length
      ? { id: confirmationId, sites: keptChangedSites } : undefined,
  };
}
