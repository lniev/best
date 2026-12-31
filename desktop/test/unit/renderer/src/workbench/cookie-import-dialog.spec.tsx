import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { BrowserCookieSource } from "@best/contracts";
import {
  CookieSourcePicker, cookieSiteRead, cookieSiteStatus, cookieSourceChoices,
} from "../../../../../src/renderer/src/workbench/cookie-import-dialog";

const edge: BrowserCookieSource = {
  family: "edge", label: "Microsoft Edge", profiles: [], unavailable: "permission-denied",
};
const chrome: BrowserCookieSource = {
  family: "chrome", label: "Google Chrome", profiles: [], unavailable: "permission-denied",
};
const firefox: BrowserCookieSource = {
  family: "firefox", label: "Firefox", selectedProfile: "two",
  profiles: [{ id: "one", name: "个人" }, { id: "two", name: "工作" }],
};

function picker(extra: Partial<ComponentProps<typeof CookieSourcePicker>> = {}) {
  const choose = vi.fn(), retry = vi.fn();
  const html = renderToStaticMarkup(
    <CookieSourcePicker
      value="" choices={cookieSourceChoices([edge, chrome, firefox], true)}
      choose={choose} retry={retry} importing={false} sitesLoading={false} failed={false}
      {...extra}
    />,
  );
  expect(choose).not.toHaveBeenCalled();
  expect(retry).not.toHaveBeenCalled();
  return html;
}

it("disables detected inaccessible browsers and combines identical reasons outside the select", () => {
  const html = picker();
  expect(html).toContain("请选择来源");
  for (const name of ["Microsoft Edge", "Google Chrome"])
    expect(html).toMatch(new RegExp('<option[^>]*disabled=""[^>]*>' + name + '（没有读取权限）</option>'));
  expect(html).toContain("Firefox（工作）");
  const note = html.split("</select>")[1];
  expect(note).toContain("Microsoft Edge、Google Chrome");
  expect(note.match(/没有读取权限/g)).toHaveLength(1);
  expect(note).toContain("重新检测");
});

it("does not silently read another browser on a partial scan, an unavailable scan, or a rescan", () => {
  expect(cookieSourceChoices([firefox], true).defaultKey).toBe("firefox:two");
  expect(cookieSourceChoices([edge, firefox], true).defaultKey).toBe("");
  expect(cookieSourceChoices([firefox], false).defaultKey).toBe("");
  const choices = cookieSourceChoices([edge, chrome], true);
  expect(choices.defaultKey).toBe("");
  expect(choices.options.every((option) => !option.source)).toBe(true);
  const html = picker({ choices });
  expect(html).toContain("暂无可用来源");
  expect(html).not.toContain("未找到支持的浏览器");
  expect(html).not.toMatch(/<select[^>]*disabled/);
});

it("keeps retry available on failure, disables it during requests, and supports the settings label", () => {
  for (const props of [{ choices: null }, { sitesLoading: true }, { importing: true }])
    expect(picker(props)).toMatch(/<button[^>]*disabled/);
  const choices = cookieSourceChoices([], false);
  expect(picker({ choices, failed: true })).not.toMatch(/<button[^>]*disabled/);
  expect(picker({ choices })).toContain("可从文件导入");
  const settings = picker({ choices, label: "浏览器来源", emptyHint: "" });
  expect(settings).toContain("浏览器来源");
  expect(settings).not.toContain("可从文件导入");
});

it("blocks source import for failed reads without claiming the current site is absent", () => {
  const source = { family: "safari", profile: "example" } as const;
  const denied = cookieSiteRead(source, { errorCode: "safari-full-disk-access", error: "原授权提示" });
  expect(denied.error).toBe("Safari 没有读取权限");
  for (const failure of [
    denied, cookieSiteRead(source), cookieSiteRead(source, {}),
    cookieSiteRead(source, { error: "读取失败" }),
    cookieSiteRead(source, { cookieSourceSites: { source: { ...source, profile: "other" }, sites: [] } }),
  ]) {
    for (const scope of ["page", "chosen", "all"] as const)
      expect(cookieSiteStatus(source, failure, scope, "example.test")).toMatchObject({
        error: expect.any(String), sitesLoading: false, missingSite: false, ready: false,
      });
  }
});

it("accepts only a successful site lookup from the currently selected scan", () => {
  const source = { family: "firefox", profile: "two" } as const;
  const sites = [{ site: "example.test", cookies: 2 }];
  const read = cookieSiteRead(source, { cookieSourceSites: { source, sites } });
  expect(cookieSiteStatus(source, read, "page", "example.test")).toMatchObject({ ready: true });
  expect(cookieSiteStatus(source, read, "page", "other.test")).toMatchObject({ missingSite: true, ready: false });
  expect(cookieSiteStatus({ ...source }, read, "all")).toMatchObject({ sitesLoading: true, ready: false });
  expect(cookieSiteStatus(undefined, read, "all")).toMatchObject({ sitesLoading: false, ready: false });
});
