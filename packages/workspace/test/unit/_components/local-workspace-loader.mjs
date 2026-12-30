import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../../src/", import.meta.url);
const components = new Set([
  "_components/local-workspace",
  "_components/account-menu",
  "_components/settings/settings-layout",
  "chat/_components/sidebar-divider",
  "chat/_components/best-brand",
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
