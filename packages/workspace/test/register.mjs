import { existsSync } from "node:fs";
import { register, registerHooks } from "node:module";

// Match bundler-style relative imports when Node strips TypeScript for tests.
const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && context.parentURL?.startsWith(root.href)) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", "/index.ts"]) {
        const file = new URL(base.href + suffix);
        if (existsSync(file)) return nextResolve(file.href, context);
      }
    }
    return nextResolve(specifier, context);
  },
});

// Chain with the existing per-view TSX loaders, without mocking shared controls.
register("./ui-loader.mjs", import.meta.url);
