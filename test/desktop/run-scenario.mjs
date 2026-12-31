import { desktopTest } from "./support/desktop.mjs";
import { replayScenario } from "./support/replay.mjs";

const [scenario, ...extra] = process.argv.slice(2);
try {
  if (!scenario || extra.length) throw new Error("用法：pnpm test:desktop:scenario <场景文件.json>");
  desktopTest(scenario, { scenario }, replayScenario);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
