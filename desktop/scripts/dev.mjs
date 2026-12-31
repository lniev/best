import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { ErrorCode } from "@best/contracts";

const pnpm = process.env.npm_execpath;
const windows = process.platform === "win32";
const args = process.argv.slice(2);
const withApi = args.includes("--with-api");
const api = new URL("http://127.0.0.1:4310/api/agent/conversations");

// A read-only request verifies the Everon API without sending a cookie or
// rotating a refresh token. Only a refused connection means we can start it.
async function apiReady() {
  let response;
  try {
    response = await fetch(api, {
      redirect: "error",
      signal: AbortSignal.timeout(2000),
    });
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return false;
    throw new Error(`无法检查 ${api.origin}，请检查本机服务。`, { cause: error });
  }
  if (response.status === 401) {
    const body = await response.json().catch(() => null);
    if (body?.code === ErrorCode.UNAUTHORIZED) return true;
  }
  throw new Error(`${api.origin} 未返回预期的 Everon API 响应，请检查端口占用或设置 BEST_DESKTOP_API_ORIGIN。`);
}

function dev(name, options = {}, args = []) {
  return spawn(process.execPath, [pnpm, "--filter", name, "run", "dev", ...args], {
    stdio: "inherit",
    ...options,
  });
}

let server;
function stopServer() {
  // Stop only the watcher tree created here. An existing API belongs to its caller.
  if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
  if (windows) {
    spawnSync("taskkill", ["/pid", String(server.pid), "/t", "/f"]);
  } else {
    process.kill(-server.pid, "SIGTERM");
  }
  server = undefined;
}

try {
  if (withApi && process.env.BEST_DESKTOP_API_ORIGIN === undefined && !(await apiReady())) {
    console.log("正在启动本机 Everon API，等待服务就绪…");
    server = dev("server", { detached: !windows, env: { ...process.env, PORT: api.port } });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.once(signal, () => {
        stopServer();
        process.exit(1);
      });
    }
    const deadline = Date.now() + 60_000;
    while (!(await apiReady())) {
      if (server.exitCode !== null || server.signalCode !== null || Date.now() >= deadline) {
        throw new Error("本机 Everon API 启动失败，请检查上方日志、server/.env 和 PostgreSQL。");
      }
      await wait(300);
    }
  }
  const [code] = await once(dev("desktop", {}, args.filter(arg => arg !== "--with-api")), "exit");
  process.exitCode = code ?? 1;
} finally {
  stopServer();
}
