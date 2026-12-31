import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../../../src/chat/_components/", import.meta.url);
const components = new Set(
  [
    "../../session",
    "../../brand",
    "conversation-history",
    "conversation-sidebar",
    "../../_components/sidebar-list",
    "conversation-forms",
    "message-activity",
    "chat-activity",
    "reasoning-summary",
    "summary-markdown",
    "summary-translation",
    "subagent-activity",
    "cloud-inspector",
    "inspector-header",
    "../../_components/tool-panel",
    "../../_components/management",
    "../../_components/feedback",
    "../../_components/approval-card",
    "cloud-computer-picker",
    "cloud-subagents",
    "context-usage",
    "file-library/summary-files",
    "file-library/index",
    "file-library/generated-files",
    "cloud-context/chips",
    "cloud-context/attachment-menu",
    "image-preview",
    "image-zoom",
    "execution-image-gallery",
    "quick-link",
    "html-preview",
    "file-library/file-preview",
    "file-library/tool-sources",
  ].map((name) => new URL(name + ".tsx", root).href),
);
const styles = new Set(
  [
    "../../brand",
    "chat",
    "../../_components/sidebar-list",
    "message-activity",
    "chat-activity",
    "reasoning-summary",
    "summary-markdown",
    "summary-translation",
    "subagent-activity",
    "inspector",
    "../../_components/tool-panel",
    "../../_components/management",
    "../../_components/feedback",
    "../../_components/approval-card",
    "cloud-computer-picker",
    "cloud-subagents",
    "context-usage",
    "file-library/summary-files",
    "file-library/file-library",
    "file-library/generated-files",
    "cloud-context/context",
    "cloud-context/attachment-menu",
    "image-preview",
    "image-zoom",
    "execution-image-gallery",
    "quick-link",
    "html-preview",
    "file-library/tool-sources",
  ].map((name) => new URL(name + ".module.css", root).href),
);

export function resolve(specifier, context, nextResolve) {
  if (components.has(context.parentURL) && specifier.startsWith(".")) {
    const url = new URL(specifier + ".tsx", context.parentURL).href;
    if (components.has(url)) return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (styles.has(url)) {
    return {
      format: "module",
      shortCircuit: true,
      source: "export default {}",
    };
  }
  if (!components.has(url)) return nextLoad(url, context);
  const { outputText } = ts.transpileModule(
    await readFile(new URL(url), "utf8"),
    {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  return { format: "module", shortCircuit: true, source: outputText };
}
