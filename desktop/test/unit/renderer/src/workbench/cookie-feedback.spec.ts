import { expect, it } from "vitest";
import { refreshFeedback } from "../../../../../src/renderer/src/workbench/cookie-feedback";

const refresh = {
  refreshedSites: [], keptChangedSites: [], missingSites: [], failedSites: [],
  upToDateSites: ["one.test"],
};
const summary = { importedCookies: 1, skippedCookies: 0, warnings: [], domains: [], refresh };

it("reserves the current label for a verified, complete result", () => {
  expect(refreshFeedback(summary)).toMatchObject({ ok: true, text: "已是最新" });
  for (const result of [
    refreshFeedback(),
    refreshFeedback({ ...summary, refresh: { ...refresh, missingSites: ["two.test"] } }),
    refreshFeedback({ ...summary, refresh: { ...refresh, failedSites: ["two.test"] } }),
    refreshFeedback({ ...summary, warnings: [{ code: "write-rejected", count: 1 }] }),
    refreshFeedback({ ...summary, skippedCookies: 1 }),
  ]) {
    expect(result.ok).toBe(false);
    expect(result.text).not.toContain("已是最新");
  }
});

it("shows only a confirmation bound to the sites returned by this refresh", () => {
  const kept = { ...refresh, keptChangedSites: ["changed.test"] };
  expect(refreshFeedback({ ...summary, refresh: kept }).confirmation).toBeUndefined();
  const confirmationId = crypto.randomUUID();
  expect(refreshFeedback({ ...summary, refresh: { ...kept, confirmationId } }).confirmation)
    .toEqual({ id: confirmationId, sites: ["changed.test"] });
});
