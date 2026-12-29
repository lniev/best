import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL(
  "../../../../src/_components/plugin-workspace/",
  import.meta.url,
);
const panel = new URL("plugin-panel.tsx", root).href;
const navigation = new URL("plugin-navigation.tsx", root).href;
const icon = new URL("../plugins/plugin-icon.tsx", root).href;
const styles = new URL("plugins.module.css", root).href;

export async function resolve(specifier, context, nextResolve) {
  if (
    context.parentURL === navigation &&
    specifier === "../plugins/plugin-icon"
  )
    return { url: icon, shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url === styles)
    return {
      format: "module",
      shortCircuit: true,
      source: "export default {}",
    };
  if (![panel, navigation, icon].includes(url)) return nextLoad(url, context);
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
