import {
  createSkillSchema,
  SKILL_LIMITS,
  SKILL_PACKAGE_LIMITS,
  type CreateSkillDto,
} from "@best/contracts";
import { z } from "zod";

export type SkillDraft = CreateSkillDto;
export type SkillFieldErrors = Partial<Record<keyof SkillDraft, string>>;
type SkillValidation =
  { ok: true; value: SkillDraft } | { ok: false; errors: SkillFieldErrors };

export function emptySkillDraft(): SkillDraft {
  return {
    name: "",
    slug: "",
    description: "",
    instructions: "",
    enabled: true,
    autoTrigger: false,
  };
}

const invalidText = "包含无法保存的字符，请检查文本";
const fieldMessages = {
  name: `请输入 1 至 ${SKILL_LIMITS.name} 个字符的技能名称`,
  slug: `请输入 1 至 ${SKILL_LIMITS.slug} 个小写字母或数字，分段可用单个连字符`,
  description: `描述不能超过 ${SKILL_LIMITS.description} 个字符`,
  instructions: `请输入非空技能指令，最多 ${SKILL_LIMITS.instructions} 个字符`,
  enabled: "启用状态无效",
  autoTrigger: "自动匹配设置无效",
  requires: `工具标识应包含主版本，必需和可选工具不能重复，合计最多 ${SKILL_PACKAGE_LIMITS.dependencies} 个`,
  optional: "请检查可选工具的标识、版本和数量",
  references: "引用路径、内容或大小不符合要求",
  sourceVersion: "来源版本格式无效",
} satisfies Record<keyof SkillDraft, string>;

export function validateSkill(draft: SkillDraft): SkillValidation {
  const result = createSkillSchema.safeParse(draft);
  if (result.success) return { ok: true, value: result.data };
  const errors: SkillFieldErrors = {};
  for (const issue of result.error.issues) {
    // The combined dependency limit and cross-group duplicates have no path.
    const field = (issue.path[0] ?? "requires") as keyof SkillDraft;
    errors[field] ??=
      issue.code === "custom" && issue.message.includes("U+0000")
        ? invalidText
        : fieldMessages[field];
  }
  return { ok: false, errors };
}

// Only read the v1 envelope. Older records have no automatic matching consent.
const localEnvelope = z.object({
  version: z.literal(1),
  userId: z.string(),
  skills: z.array(z.unknown()),
});
const localRecord = z.object({
  id: z.string().trim().min(1),
  name: z.string(),
  slug: z.string(),
  description: z.string(),
  instructions: z.string(),
  enabled: z.boolean(),
});

export type LocalSkill = { id: string; input: SkillDraft };
type SkillLoadResult =
  | { ok: true; skills: LocalSkill[]; invalid: number }
  | { ok: false; message: string };

export function skillsStorageKey(userId: string) {
  return `best.skills.v1:${encodeURIComponent(userId)}`;
}

function receiptKey(userId: string, id: string) {
  return `best.skills.imported.v1:${encodeURIComponent(userId)}:${encodeURIComponent(id)}`;
}

// A receipt contains no skill content and survives renames and cloud deletion.
export function markImported(userId: string, id: string) {
  try {
    const key = receiptKey(userId, id);
    window.localStorage.setItem(key, "1");
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export function loadSkills(userId: string): SkillLoadResult {
  if (typeof userId !== "string" || !userId.trim())
    return { ok: false, message: "尚未确认登录身份，未读取本地技能。" };
  const corrupted = {
    ok: false,
    message: "本地技能数据异常，已保留原始数据。",
  } as const;
  try {
    const storage = window.localStorage;
    const raw = storage.getItem(skillsStorageKey(userId));
    if (raw === null) return { ok: true, skills: [], invalid: 0 };
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return corrupted;
    }
    const envelope = localEnvelope.safeParse(decoded);
    if (!envelope.success || envelope.data.userId !== userId) return corrupted;

    const ids = new Set<string>();
    const slugs = new Set<string>();
    const skills: LocalSkill[] = [];
    let invalid = 0;
    for (const item of envelope.data.skills) {
      const record = localRecord.safeParse(item);
      if (!record.success) {
        invalid++;
        continue;
      }
      const { id, ...fields } = record.data;
      const input = createSkillSchema.safeParse({
        ...fields,
        autoTrigger: false,
      });
      if (!input.success) {
        invalid++;
        continue;
      }
      if (ids.has(id) || slugs.has(input.data.slug)) return corrupted;
      ids.add(id);
      slugs.add(input.data.slug);
      if (storage.getItem(receiptKey(userId, id)) !== "1")
        skills.push({ id, input: input.data });
    }
    return { ok: true, skills, invalid };
  } catch {
    return { ok: false, message: "无法读取本地技能，请检查浏览器存储权限。" };
  }
}
