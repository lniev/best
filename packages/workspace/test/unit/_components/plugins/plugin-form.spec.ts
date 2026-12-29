import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePluginBinding, type PluginList } from "@best/contracts";
import {
  filterPlugins,
  installationRef,
  pluginDraft,
  validatePlugin,
} from "../../../../src/_components/plugins/plugin-form";

const item = {
  installationId: crypto.randomUUID(),
  name: "团队日历",
  version: 2,
  icon: "calendar",
  enabled: true,
  binding: parsePluginBinding("https://calendar.example.org/month")!,
} as const;
const data: PluginList = {
  userId: 101,
  catalogVersion: 3,
  pinsVersion: 1,
  list: [item],
  pinnedIds: [],
};

test("plugin drafts trim names and normalize public URLs, including optional local icons", () => {
  const draft = pluginDraft();
  assert.deepEqual(draft, { name: "", url: "", icon: null });
  const valid = validatePlugin(
    { ...draft, name: "  日历 ", url: "https://Calendar.Example.org:443" },
    data,
  );
  assert.deepEqual(valid.input, {
    name: "日历",
    url: "https://calendar.example.org/",
    icon: null,
  });
  assert.equal(valid.binding?.origin, "https://calendar.example.org");
  for (const name of ["", "   ", "日\u202e历", "a".repeat(65)]) {
    assert.ok(validatePlugin({ ...valid.input!, name }, data).errors.name);
  }
  for (const url of [
    "http://bad.org/",
    "https://localhost",
    "https://127.0.0.1/",
    "https://a@b.io/",
    "https://a.io/?secret",
    "https://a.io/#",
    " https://a.io/",
  ]) {
    const result = validatePlugin({ ...valid.input!, url }, data);
    assert.ok(result.errors.url);
    assert.equal(result.input, undefined);
  }
});

test("an edit keeps its own URL and captured version while rejecting duplicate registrations", () => {
  const draft = pluginDraft(item);
  const normalized = {
    ...draft,
    url: "https://Calendar.Example.org:443/month",
  };
  assert.equal(
    validatePlugin(normalized, data, item).input?.url,
    item.binding.url,
  );
  assert.equal(validatePlugin(normalized, data).input, undefined);
  const next = { ...data, list: [{ ...item, version: 3, name: "新名称" }] };
  assert.equal(validatePlugin(draft, next, item).input?.name, "团队日历");
  assert.deepEqual(installationRef(item), {
    installationId: item.installationId,
    expectedVersion: 2,
  });
});

test("search uses only application name and canonical URL, ignoring case and outer space", () => {
  for (const term of ["", "日历", " calendar.EXAMPLE ", "/Month"])
    assert.deepEqual(filterPlugins(data.list, term), [item]);
  assert.deepEqual(filterPlugins(data.list, item.installationId), []);
});
