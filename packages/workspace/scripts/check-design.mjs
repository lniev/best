import { fileURLToPath } from "node:url";
import { checkDesign } from "./design-rules.ts";

const { files, tokens, findings } = checkDesign(fileURLToPath(new URL("../../../", import.meta.url)));
for (const { file, line, rule, message } of findings) {
  console.error(`${file}:${line} [${rule}] ${message}`);
}
console.log(`Everon 视觉规范 · 检查 ${files} 个文件、${tokens} 个令牌，发现 ${findings.length} 个问题`);
if (findings.length) process.exitCode = 1;
