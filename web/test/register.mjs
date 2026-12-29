import { existsSync } from "node:fs";
import { registerHooks } from "node:module";

// Node strips TypeScript natively but does not resolve Next's @/ alias or
// extensionless imports, including Next's public server entry point.
const source = new URL("../src/", import.meta.url);
const workspace = new URL(
  "../",
  import.meta.resolve("@best/workspace/plugin-runtime"),
);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server")
      return nextResolve("next/server.js", context);
    const alias = specifier.startsWith("@/");
    const relative =
      specifier.startsWith(".") &&
      [source, workspace].some((root) =>
        context.parentURL?.startsWith(root.href),
      );
    if (alias || relative) {
      const base = alias
        ? new URL(specifier.slice(2), source)
        : new URL(specifier, context.parentURL);
      for (const suffix of [".ts", "/index.ts"]) {
        const file = new URL(base.href + suffix);
        if (existsSync(file)) return nextResolve(file.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});
