import { desktopTest } from "../support/desktop.mjs";
import { replayScenario } from "../support/replay.mjs";

for (const [file, name] of [
  ["conversation", "主侧聊天的流式回复、审批、独立用量与压缩"],
  ["interruptions", "网络异常、进程断开、用户停止和后续恢复"],
]) {
  desktopTest(name, { scenario: new URL(`../scenarios/${file}.json`, import.meta.url) }, replayScenario);
}
