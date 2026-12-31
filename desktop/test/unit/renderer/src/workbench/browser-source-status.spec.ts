import { expect, it } from "vitest";
import { browserSourceReason } from "../../../../../src/renderer/src/workbench/browser-source-status";

it("distinguishes permission, profile and configuration read failures", () => {
  expect(browserSourceReason("permission-denied")).toBe("没有读取权限");
  expect(browserSourceReason("no-profile")).toBe("未找到可用配置");
  expect(browserSourceReason("read-failed")).toBe("读取配置失败");
});
