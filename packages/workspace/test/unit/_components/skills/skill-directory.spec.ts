import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FileText, Languages, Mail } from "lucide-react";
import type { SkillSummary } from "@best/contracts";
import type { SkillDirectoryProps } from "../../../../src/_components/skills/skill-directory";
import { skillDirectoryIcon } from "../../../../src/_components/skills/skill-directory-icon";

register("./skill-directory-loader.mjs", import.meta.url);
const { SkillDirectory } =
  await import("../../../../src/_components/skills/skill-directory.tsx");

const skill: SkillSummary = {
  id: crypto.randomUUID(),
  name: "整理笔记",
  slug: "notes",
  description: "按主题整理",
  autoTrigger: true,
  enabled: true,
  version: 3,
};

function render(
  state: Partial<SkillDirectoryProps["state"]> = {},
  props: Partial<Omit<SkillDirectoryProps, "state">> = {},
) {
  const unexpected = () => assert.fail("render invoked an action");
  return renderToStaticMarkup(
    createElement(SkillDirectory, {
      state: {
        skills: [],
        search: "",
        loading: false,
        loadingMore: false,
        hasMore: false,
        more: unexpected,
        retry: undefined,
        error: undefined,
        ...state,
      },
      disabled: false,
      onSelect: unexpected,
      onAction: unexpected,
      onSearch: unexpected,
      ...props,
    }),
  );
}

test("shows only the supplied summaries, their independent flags and a slug for empty descriptions", () => {
  const second = {
    ...skill,
    id: crypto.randomUUID(),
    name: "翻译<内容>",
    slug: "translate",
    enabled: false,
    description: "",
  };
  const html = render({ skills: [{ ...skill, autoTrigger: false }, second] });
  assert.match(html, /我的技能<span>2<\/span>/);
  assert.match(html, /按主题整理/);
  assert.match(html, /翻译&lt;内容&gt;/);
  assert.match(html, /<bdi>translate<\/bdi>/);
  assert.equal(html.match(/>自动</g)?.length, 1);
  assert.equal(html.match(/>已停用</g)?.length, 1);
  assert.equal(html.match(/aria-haspopup="menu"/g)?.length, 2);
});

test("the directory keeps edit and management actions separate when disabled", () => {
  const html = render({ skills: [skill] }, { disabled: true });
  const row = html.match(/<li>.*?data-management-row="".*?<\/li>/)?.[0];
  assert.ok(row);
  const buttons = row.match(/<button\b[^>]*>/g) ?? [];
  assert.equal(buttons.length, 2);
  assert.match(buttons[0], /aria-haspopup="dialog"/);
  assert.match(buttons[1], /aria-label="管理技能：整理笔记"/);
  for (const button of buttons) assert.match(button, / disabled=""/);
  assert.doesNotMatch(row, /<button\b(?:(?!<\/button>)[\s\S])*<button\b/);
});

test("picks a local icon by name, then slug, with a document fallback", () => {
  const mail = { ...skill, slug: "sort-mail" };
  assert.equal(skillDirectoryIcon({ ...mail, name: "翻译" }).Icon, Languages);
  assert.equal(skillDirectoryIcon(mail).Icon, Mail);
  assert.equal(skillDirectoryIcon(skill).Icon, FileText);
});

test("keeps rows during pagination and avoids announcing a partial count as a total", () => {
  const state = { skills: [skill], hasMore: true };
  const html = render(state);
  assert.match(html, /已加载 1/);
  assert.match(html, /加载更多/);
  assert.match(
    render({ ...state, loadingMore: true }),
    /<button\b[^>]* disabled=""[^>]*>正在加载…/,
  );
  const failed = render({ ...state, error: "读取失败", retry: () => {} });
  assert.match(failed, /整理笔记/);
  assert.match(failed, /role="alert".*读取失败.*重试/);
  assert.doesNotMatch(failed, /加载更多|还没有技能/);
});

test("distinguishes initial load, empty account, no matches and invalid input", () => {
  const loading = render({ loading: true });
  assert.match(loading, /正在加载技能/);
  assert.doesNotMatch(loading, /还没有技能|未找到匹配|我的技能<span>0/);
  assert.match(render({ search: " " }), /还没有技能/);
  const searched = render({ search: "笔记" });
  assert.match(searched, /value="笔记"/);
  assert.match(searched, /未找到匹配的技能.*清空搜索条件/);
  const invalid = render({ error: "搜索内容无效" });
  assert.match(invalid, /role="alert".*搜索内容无效/);
  assert.doesNotMatch(invalid, /重试|还没有技能/);
});

test("exposes injected import and notice while unconfigured tabs stay disabled", () => {
  const html = render({}, { importSlot: "导入本地技能", notice: "操作失败" });
  assert.match(html, /导入本地技能.*新建技能/);
  assert.match(html, /操作失败/);
  assert.match(html, /插件暂不可用/);
  assert.match(html, /aria-disabled="true"[^>]*><bdi>插件</);
  assert.match(html, /aria-selected="true"[^>]*><bdi>技能</);
  assert.match(html, /aria-disabled="true"[^>]*><bdi>MCP</);
});

test("a controlled MCP panel replaces skill actions, search and list together", () => {
  const html = render(
    { skills: [skill] },
    {
      importSlot: "导入本地技能",
      mcp: {
        active: true,
        onChange: () => assert.fail("unexpected tab change"),
        content: "服务列表",
        actions: "添加服务",
        toolbar: "筛选服务",
      },
    },
  );
  assert.match(html, /aria-selected="true"[^>]*><bdi>MCP</);
  assert.match(html, /添加服务.*筛选服务.*服务列表/);
  assert.doesNotMatch(html, /导入本地技能|新建技能|搜索技能|我的技能|整理笔记/);
});

test("opens the plugin catalog by default and on a return visit", () => {
  const plugins = {
    actions: "添加应用",
    search: "日历",
    onSearch: () => assert.fail("unexpected search"),
    content: "应用列表",
  };
  const initial = render({}, { plugins });
  assert.match(initial, /aria-selected="true"[^>]*><bdi>插件</);
  assert.doesNotMatch(
    initial,
    /插件暂不可用|aria-disabled="true"[^>]*><bdi>插件</,
  );
  const html = render(
    { skills: [skill], search: "笔记" },
    { plugins, pluginVisit: 1 },
  );
  assert.match(html, /aria-selected="true"[^>]*><bdi>插件</);
  assert.match(html, /添加应用.*搜索插件.*value="日历".*应用列表/);
  assert.doesNotMatch(html, /新建技能|搜索技能|我的技能|整理笔记/);
});

test("desktop keeps its caption and presents a single shared directory toolbar", () => {
  const renderCaption: SkillDirectoryProps["renderCaption"] = (content) =>
    createElement("header", { "data-test-caption": "" }, content);
  const desktop = render({}, { renderCaption, importSlot: "导入技能包" });
  assert.match(
    desktop,
    /^<header .*<\/header><main .*扩展中心.*<h1>插件.*浏览目录.*导入技能包.*搜索技能/,
  );
  assert.equal(desktop.match(/<h1>/g)?.length, 1);
  assert.equal(desktop.match(/导入技能包/g)?.length, 1);
  assert.match(desktop, /MCP暂不可用/);
  const plugins = render(
    {},
    {
      renderCaption,
      pluginVisit: 1,
      plugins: {
        actions: "添加应用",
        content: "应用列表",
        search: "",
        onSearch: () => assert.fail("unexpected search"),
      },
    },
  );
  assert.match(
    plugins,
    /^<header .*<\/header><main .*浏览目录.*添加应用.*搜索插件.*应用列表/,
  );
  assert.doesNotMatch(plugins, /新建技能|搜索会话/);
  assert.match(
    render(),
    /^<main .*<h1>插件<\/h1>.*管理插件、应用、MCP 和技能.*浏览目录/,
  );
});

const { LocalSkillDirectory } =
  await import("../../../../src/_components/skills/local-skill-directory.tsx");

type LocalCatalog = NonNullable<SkillDirectoryProps["localSkills"]>;

const catalog: LocalCatalog = {
  available: true,
  skills: [
    {
      id: "skill-a",
      revision: "v1",
      name: "整理代码",
      slug: "review-code",
      description: "本机说明",
      sources: ["编辑器", "项目"],
    },
    {
      id: "skill-b",
      revision: "v2",
      name: "比较文档",
      slug: "compare-files",
      description: "对比两段正文",
      sources: ["独立来源"],
    },
  ],
  loading: false,
  error: "",
  warnings: [],
  truncated: false,
  reload: () => assert.fail("unexpected"),
  read: async () => assert.fail("unexpected"),
  canConfigure: false,
  configure: async () => {
    throw new Error("未提供本机设置");
  },
};

const local = (search: string, patch: Partial<LocalCatalog> = {}) =>
  renderToStaticMarkup(
    createElement(LocalSkillDirectory, {
      catalog: { ...catalog, ...patch },
      disabled: false,
      search,
      clear: () => assert.fail("unexpected"),
    }),
  );

test("shows local skills controls and hides local rows behind 我的技能", () => {
  const withLocal = render({ skills: [skill] }, { localSkills: catalog });
  assert.match(withLocal, /个人技能/);
  assert.match(withLocal, /本机技能/);
  assert.match(withLocal, /我的技能/);
  assert.doesNotMatch(withLocal, /整理代码/);
  const withoutLocal = render({}, {});
  assert.doesNotMatch(withoutLocal, /本机技能/);
});

test("filters local skills purely in memory without reading or writing", () => {
  assert.match(local("REVIEW-CODE"), /整理代码/);
  assert.doesNotMatch(local("REVIEW-CODE"), /比较文档/);
  assert.match(local("编辑器"), /整理代码/);
  assert.doesNotMatch(local("编辑器"), /比较文档/);
  assert.match(local("两段正文"), /比较文档/);
  assert.doesNotMatch(local("两段正文"), /整理代码/);
  assert.match(local("不存在的关键词"), /(暂无|没有|未找到|无匹配)/);
  const html = local("");
  assert.match(html, /编辑器/);
  assert.match(html, /独立来源/);
  assert.match(html, /不会上传到账号/);
  assert.doesNotMatch(html, /只读文本|instructions/);
});

test("renders localized loading, error, warnings, truncation and empty states", () => {
  assert.match(local("", { loading: true }), /正在加载本机技能/);
  const errored = local("", { error: "无法读取本机技能" });
  assert.match(errored, /无法读取本机技能/);
  assert.match(errored, /重试/);
  const warned = local("", { warnings: ["跳过了一个不可读目录"] });
  assert.match(warned, /跳过了一个不可读目录/);
  assert.match(warned, /查看 1 条提示/);
  assert.match(local("", { truncated: true }), /(已截断|超出|仅显示|过多)/);
  assert.match(local("", { skills: [] }), /暂未安装技能/);
});
