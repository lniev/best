import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import { resolve } from "node:path";

export default defineConfig({
  main: {
    build: {
      // Avoid embedding absolute dependency paths from the build machine.
      rolldownOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
          'mcp-token-worker': resolve(__dirname, '../packages/mcp-client/dist/token-worker.js'),
          'history-worker': resolve(__dirname, 'src/main/storage/history-worker.ts'),
          'embedding-worker': resolve(__dirname, 'src/main/plugins/code-guide/embedding-worker.ts'),
          'cookie-import-worker': resolve(__dirname, 'src/main/browser/cookie-import/worker.ts'),
        },
        external: ["node:original-fs", "node-pty", "sharp", "onnxruntime-node"],
        experimental: { attachDebugInfo: "none" },
      },
    },
    plugins: [
      {
        name: "best-reader-physical-files",
        enforce: "pre",
        // Electron exposes the app.asar root as a virtual directory. Only
        // the release verifier must see its on-disk identity and ownership.
        transform(code, id) {
          if (id !== resolve(__dirname, "src/main/local-plugins/reader-release.ts")) return;
          const source = code.replace(/from ["']node:fs["']/, 'from "node:original-fs"');
          if (source === code) this.error("Missing reader verifier filesystem import");
          return source;
        },
      },
    ],
  },
  preload: {
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: { dedupe: ["react", "react-dom"] },
    plugins: [{
      // A sandboxed preload can require Electron, but cannot load another
      // generated JS file. Even a shared inline stylesheet can create one.
      name: "everon-self-contained-preload",
      generateBundle(_, bundle) {
        for (const item of Object.values(bundle)) {
          if (item.type !== "chunk" || !item.isEntry) continue;
          for (const name of [...item.imports, ...item.dynamicImports]) {
            if (bundle[name]?.type === "chunk") {
              this.error(`Sandboxed preload ${item.fileName} cannot load ${name}`);
            }
          }
        }
      },
    }],
    build: {
      rolldownOptions: {
        experimental: { attachDebugInfo: "none" },
        input: {
          index: resolve(__dirname, "src/preload/index.ts"),
          caption: resolve(__dirname, "src/preload/caption.ts"),
          plugins: resolve(__dirname, "src/preload/plugins.ts"),
          agent: resolve(__dirname, "src/preload/agent.ts"),
          "tab-window": resolve(__dirname, "src/preload/tab-window.ts"),
          "plugin-sdk": resolve(__dirname, "src/preload/plugin-sdk.ts"),
        },
      },
    },
  },
  renderer: {
    server: {
      host: "127.0.0.1",
      port: 14313,
      strictPort: false,
      cors: false,
      fs: {
        // Keep Vite's file server out of the main process and other applications.
        allow: ["src/renderer", "node_modules", "../node_modules", "../packages"].map((path) =>
          resolve(__dirname, path),
        ),
      },
    },
    resolve: { dedupe: ["react", "react-dom", "@tanstack/react-query"] },
    plugins: [
      react(),
      tailwindcss(),
      {
        // electron-vite defaults to file-relative assets. Our HTTPS origin also serves deep links.
        name: "best-renderer-origin",
        config: () => ({ base: "/" }),
      },
    ],
    build: {
      minify: true,
      rolldownOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
          "tab-window": resolve(__dirname, "src/renderer/tab-window.html"),
        },
      },
    },
  },
});
