import { readFileSync } from "node:fs";
import { z } from "zod";

const count = z.int().min(0).max(1_000_000_000);
const text = z.string().refine(value => !!value.trim(), "内容不能为空");
const edit = z.strictObject({
  path: text.refine(path => !/[\\:\0]/.test(path) &&
    path.split("/").every(p => p && p !== "." && p !== ".."), "必须使用项目内的相对路径"),
  before: z.string(),
  after: z.string(),
});
const usage = z.strictObject({
  input: count, output: count, cached: count.default(0),
  used: count, size: count.min(1), decodeMs: z.int().min(50).optional(),
}).refine(u => u.cached <= u.input && u.used <= u.size, "缓存不能超过输入，用量不能超过窗口");
const turn = z.strictObject({
  chat: z.enum(["main", "side"]).default("main"),
  prompt: text.refine(value => value === value.trim() && !["/compact", "/usage"].includes(value),
    "提问两端不能有空白，/compact 和 /usage 为保留命令"),
  reply: z.string().default(""),
  expectText: text.optional(),
  edits: z.array(edit).default([]),
  stream: z.strictObject({
    chunkSize: z.int().min(1).default(1),
    intervalMs: z.int().min(1).max(5000).default(60),
  }).optional(),
  approval: z.strictObject({
    command: text,
    decision: z.enum(["allow", "deny"]),
    delayMs: z.int().min(0).max(60_000).default(0),
    deniedReply: text.default("本次操作已拒绝。"),
  }).optional(),
  usage: usage.optional(),
  compact: z.strictObject({
    mode: z.enum(["auto", "manual", "threshold"]),
    after: count,
    messages: count.min(1).default(2),
    delayMs: z.int().min(0).max(5000).default(400),
  }).optional(),
  terminalProbe: z.enum(["main", "side"]).optional(),
  outcome: z.enum(["complete", "network", "disconnect", "cancel"]).default("complete"),
}).superRefine((t, ctx) => {
  const fail = message => ctx.addIssue({ code: "custom", message });
  if (t.outcome === "complete" && !t.reply.trim() && t.approval?.decision !== "deny")
    fail("正常轮次需要配置 reply");
  if (t.compact && (!t.usage || t.compact.after >= t.usage.used))
    fail("压缩需要提供 usage，且 compact.after 应小于 usage.used");
  if ((t.outcome !== "complete" || t.approval?.decision === "deny") && t.usage)
    fail("失败、停止或拒绝的轮次不记录用量");
  if (t.approval?.decision === "deny" && t.outcome !== "complete")
    fail("拒绝操作后不再模拟其他异常");
  if (new Set(t.edits.map(e => e.path)).size !== t.edits.length)
    fail("同一轮不能重复编辑同一文件");
});

const scenario = z.strictObject({
  turns: z.array(turn).min(1).refine(turns => new Set(turns.map(t => t.prompt)).size === turns.length,
    "同一场景中的提问必须唯一"),
});

export function loadScenario(file) {
  try {
    return scenario.parse(JSON.parse(readFileSync(file, "utf8"))).turns;
  } catch (error) {
    const detail = error instanceof z.ZodError ? z.prettifyError(error) : error.message;
    throw new Error(`无法加载场景 ${file}\n${detail}`, { cause: error });
  }
}

export function scenarioTurns({ turns, scenario: file }) {
  if (file === undefined) {
    if (turns === undefined || (Array.isArray(turns) && !turns.length)) return [];
    return scenario.parse({ turns }).turns;
  }
  if (turns !== undefined) throw new Error("scenario 和 turns 只能指定一个");
  return loadScenario(file);
}
