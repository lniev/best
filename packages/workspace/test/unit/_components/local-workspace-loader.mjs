import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../../src/", import.meta.url);
const components = new Set([
  "_components/local-workspace",
  "_components/desktop-caption",
  "_components/account-menu",
  "_components/navigation-button",
  "_components/workspace-rail",
  "_components/management",
  "_components/feedback",
  "_components/approval-card",
  "_components/computer-approval",
  "_components/cookie-import-view",
  "_components/settings/feedback-preview",
  "_components/plugin-tasks/plugin-task-preview",
  "_components/plugin-tasks/task-panel",
  "_components/plugin-tasks/task-row",
  "_components/plugin-tasks/task-results",
  "_components/plugin-tasks/task-controls",
  "chat/_components/chat-confirmation",
  "_components/sidebar-list",
  "_components/tool-panel",
  "_components/tools/review",
  "_components/tools/turn-change-summary",
  "_components/tools/browser",
  "_components/tools/terminal",
  "_components/tools/editor",
  "_components/tools/source-view",
  "_components/settings/tools-preview",
  "_components/settings/choices-preview",
  "_components/settings/files-preview",
  "chat/_components/cloud-context/chips",
  "chat/_components/cloud-context/attachment-menu",
  "chat/_components/file-library/file-preview",
  "chat/_components/file-library/index",
  "chat/_components/file-library/generated-files",
  "chat/_components/image-preview",
  "chat/_components/image-zoom",
  "chat/_components/html-preview",
  "chat/_components/quick-link",
  "chat/_components/execution-image-gallery",
  "chat/_components/agent-picker",
  "chat/_components/permission-menu",
  "chat/_components/skill-picker",
  "chat/_components/context-usage",
  "chat/_components/chat-model",
  "chat/_components/model-picker/index",
  "chat/_components/model-picker/effort-slider",
  "chat/_components/turn-rail",
  "chat/_components/message-find",
  "chat/_components/conversation-sidebar",
  "_components/settings/settings-layout",
  "_components/settings/component-preview",
  "_components/settings/design-preview",
  "_components/settings/visual-check",
  "_components/settings/chat-preview",
  "_components/settings/navigation-preview",
  "_components/settings/turn-change-preview",
  "_components/settings/management-preview",
  "_components/settings/workday-preview",
  "_components/automation/model",
  "_components/automation/board-rows",
  "_components/automation/tasks",
  "chat/_components/resource-space/preview",
  "_components/settings/agents/index",
  "_components/settings/agents/agent-catalog-row",
  "_components/skills/catalog",
  "chat/_components/inspector-header",
  "chat/_components/chat-input",
  "chat/_components/chat-queue",
  "chat/_components/chat-activity",
  "chat/_components/message-view",
  "chat/_components/sidebar-divider",
  "brand",
  "session",
].map(name => new URL(name + ".tsx", root).href));

export function resolve(specifier, context, nextResolve) {
  if (components.has(context.parentURL) && specifier.startsWith(".")) {
    const url = new URL(specifier + ".tsx", context.parentURL).href;
    if (components.has(url)) return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith(root.href) && url.endsWith(".module.css"))
    return { format: "module", shortCircuit: true, source: "export default {}" };
  if (!components.has(url)) return nextLoad(url, context);
  const { outputText } = ts.transpileModule(await readFile(new URL(url), "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return { format: "module", shortCircuit: true, source: outputText };
}
