import {
  createSkillSchema,
  deleteSkillQuerySchema,
  skillIdSchema,
  skillListSchema,
  skillQuerySchema,
  skillSchema,
  skillToolListSchema,
  updateSkillSchema,
  type CreateSkillDto,
  type Skill,
  type SkillList,
  type SkillQueryDto,
  type SkillToolList,
  type UpdateSkillDto,
} from "@best/contracts";
import type { ZodType } from "zod";
import { ApiError } from "@best/api-client";
import type { GeneratedApi } from "../api";

// Orval checks the envelope. Shared refinements also check the unwrapped
// fields (including non-blank Markdown and valid UTF-16).
function validateData<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success)
    throw new ApiError("validation", "技能响应格式不符合接口约定");
  return result.data;
}

export async function fetchSkillTools(
  api: GeneratedApi,
  signal?: AbortSignal,
): Promise<SkillToolList> {
  const data = await api.listSkillTools({
    baseUrl: window.location.origin,
    signal,
  });
  return validateData(skillToolListSchema, data);
}

export async function fetchSkills(
  api: GeneratedApi,
  query: Partial<SkillQueryDto>,
  signal?: AbortSignal,
): Promise<SkillList> {
  const data = await api.listSkills(skillQuerySchema.parse(query), {
    baseUrl: window.location.origin,
    signal,
  });
  return validateData(skillListSchema, data);
}

export async function fetchSkill(
  api: GeneratedApi,
  id: string,
  signal?: AbortSignal,
): Promise<Skill> {
  const data = await api.getSkill(skillIdSchema.parse(id), {
    baseUrl: window.location.origin,
    signal,
  });
  return validateData(skillSchema, data);
}

export async function createSkill(
  api: GeneratedApi,
  input: CreateSkillDto,
  signal?: AbortSignal,
): Promise<Skill> {
  const data = await api.createSkill(createSkillSchema.parse(input), {
    baseUrl: window.location.origin,
    signal,
    replay: false,
  });
  return validateData(skillSchema, data);
}

export async function updateSkill(
  api: GeneratedApi,
  id: string,
  input: UpdateSkillDto,
  signal?: AbortSignal,
): Promise<Skill> {
  const data = await api.updateSkill(
    skillIdSchema.parse(id),
    updateSkillSchema.parse(input),
    { baseUrl: window.location.origin, signal, replay: false },
  );
  return validateData(skillSchema, data);
}

export async function deleteSkill(
  api: GeneratedApi,
  id: string,
  expectedVersion: number,
  signal?: AbortSignal,
): Promise<null> {
  return api.deleteSkill(
    skillIdSchema.parse(id),
    deleteSkillQuerySchema.parse({ expectedVersion }),
    { baseUrl: window.location.origin, signal, replay: false },
  );
}
