import { z } from 'zod';
import { isoDateTimeSchema, uuidSchema } from '../agent/shared.js';

const PG_INT_MAX = 2_147_483_647;
const MODEL_NAME_MAX = 100;
const MODEL_KEY_MAX = 200;
const PROVIDER_ID_MAX = 100;
const PROVIDER_NAME_MAX = 100;
const PROVIDER_BASE_URL_MAX = 2048;
const MODEL_USER_SEARCH_MAX = 200;
const MODEL_USER_PAGE_DEFAULT = 1;
const MODEL_USER_PAGE_SIZE_DEFAULT = 20;
const MODEL_USER_PAGE_SIZE_MAX = 100;
const MODEL_TEST_ERROR_MAX = 500;

const IDENTIFIER_PATTERN = /^[^\s\u0000-\u001F\u007F-\u009F]+$/;

const userIdSchema = z
  .int()
  .min(1)
  .max(PG_INT_MAX)
  .describe('用户 ID（正整数，最大 2147483647）');

const modelNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MODEL_NAME_MAX)
  .describe('模型名称，去除首尾空白后 1–100 个字符');

const modelKeySchema = z
  .string()
  .min(1)
  .max(MODEL_KEY_MAX)
  .regex(IDENTIFIER_PATTERN, '模型标识不能包含空白或控制字符')
  .describe('模型标识，非空且不含空白或控制字符，最长 200 个字符');

const providerIdSchema = z
  .string()
  .min(1)
  .max(PROVIDER_ID_MAX)
  .regex(IDENTIFIER_PATTERN, '连接标识不能包含空白或控制字符')
  .describe('服务端模型连接标识，非空且不含空白或控制字符');

const maxOutputTokensSchema = z
  .int()
  .min(1)
  .max(PG_INT_MAX)
  .nullable()
  .describe('最大输出 Token 数；正整数且不超过 2147483647，不限制时为 null');

const modelScopeSchema = z
  .enum(['all', 'selected'])
  .describe('授权范围：all 为全部用户，selected 为指定用户');

const modelUserIdsSchema = z
  .array(userIdSchema)
  .describe(
    '指定用户 ID 列表；仅正整数、不可重复，all 时必须为空，selected 时至少一名',
  );

const modelTestStatusSchema = z
  .enum(['untested', 'passed', 'failed'])
  .describe('最近一次连通测试状态');

function queryIntegerSchema(max: number, defaultValue: number) {
  return z.preprocess(
    (value) =>
      typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value,
    z.int().min(1).max(max).default(defaultValue),
  );
}

function isSafePublicBaseUrl(value: string): boolean {
  if (
    !/^https?:\/\//i.test(value) ||
    /[\s\u0000-\u001F\u007F-\u009F]/.test(value) ||
    /^https?:\/\/[^/?#]*@/i.test(value)
  ) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === '' &&
    !value.includes('?') &&
    !value.includes('#')
  );
}

function refineModelScopeUsers(
  value: { scope: 'all' | 'selected'; users: ModelUser[] },
  ctx: z.RefinementCtx,
) {
  if (value.scope === 'all' && value.users.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['users'],
      message: '授权范围为全部用户时 users 必须为空数组',
    });
  }
  if (value.scope === 'selected' && value.users.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['users'],
      message: '授权范围为指定用户时至少需要一名用户',
    });
  }
}

function refineModelScopeUserIds(
  value: { scope: 'all' | 'selected'; userIds: number[] },
  ctx: z.RefinementCtx,
) {
  if (value.scope === 'all' && value.userIds.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['userIds'],
      message: '授权范围为全部用户时 userIds 必须为空数组',
    });
  }
  if (value.scope === 'selected' && value.userIds.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['userIds'],
      message: '授权范围为指定用户时至少需要一名用户',
    });
  }
  const seen = new Set<number>();
  for (const [index, id] of value.userIds.entries()) {
    if (seen.has(id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['userIds', index],
        message: 'userIds 不能包含重复用户',
      });
    }
    seen.add(id);
  }
}

export const modelAccessSchema = z
  .strictObject({
    canManageModels: z.boolean().describe('当前登录用户是否可管理模型'),
  })
  .describe('当前登录用户的模型管理权限');
export type ModelAccess = z.infer<typeof modelAccessSchema>;

export const modelUserSchema = z
  .strictObject({
    id: userIdSchema,
    username: z.string().min(1).describe('用户名'),
  })
  .describe('可选模型用户的最小公开信息');
export type ModelUser = z.infer<typeof modelUserSchema>;

export const modelUserQuerySchema = z
  .strictObject({
    search: z
      .string()
      .trim()
      .max(MODEL_USER_SEARCH_MAX)
      .optional()
      .describe('按用户名搜索，去除首尾空白后最多 200 个字符；空串视为无搜索'),
    page: queryIntegerSchema(PG_INT_MAX, MODEL_USER_PAGE_DEFAULT).describe(
      '页码，从 1 开始，默认 1',
    ),
    pageSize: queryIntegerSchema(
      MODEL_USER_PAGE_SIZE_MAX,
      MODEL_USER_PAGE_SIZE_DEFAULT,
    ).describe('每页数量，默认 20，最大 100'),
  })
  .describe('管理员搜索可选模型用户的查询参数');
export type ModelUserQueryDto = z.infer<typeof modelUserQuerySchema>;

export const modelUserPageSchema = z
  .strictObject({
    list: z.array(modelUserSchema).describe('当前页用户列表'),
    total: z.int().nonnegative().describe('符合条件的用户总数'),
    page: z.int().min(1).max(PG_INT_MAX).describe('当前页码'),
    pageSize: z.int().min(1).max(MODEL_USER_PAGE_SIZE_MAX).describe('每页数量'),
  })
  .describe('可选模型用户分页结果');
export type ModelUserPage = z.infer<typeof modelUserPageSchema>;

export const modelProviderSchema = z
  .strictObject({
    id: providerIdSchema,
    name: z
      .string()
      .trim()
      .min(1)
      .max(PROVIDER_NAME_MAX)
      .describe('连接显示名称，去除首尾空白后 1–100 个字符'),
    protocol: z.literal('openai-compatible').describe('服务商协议'),
    baseUrl: z
      .string()
      .min(1)
      .max(PROVIDER_BASE_URL_MAX)
      .refine(isSafePublicBaseUrl, {
        message: '接口根地址必须是安全的公开地址，不含凭据、查询参数或片段',
      })
      .describe(
        '服务商接口根地址（只读，由服务端配置，不含凭据、查询参数或片段）',
      ),
    configured: z.boolean().describe('服务端是否已配置该连接的凭据'),
  })
  .describe('只读的服务商连接信息，不包含凭据');
export type ModelProvider = z.infer<typeof modelProviderSchema>;

export const modelProviderListSchema = z
  .strictObject({
    list: z.array(modelProviderSchema).describe('服务商连接列表'),
  })
  .describe('只读服务商连接列表');
export type ModelProviderList = z.infer<typeof modelProviderListSchema>;

export const modelParamsSchema = z
  .strictObject({
    id: uuidSchema.describe('模型标识（UUID）'),
  })
  .describe('模型路径参数');
export type ModelParamsDto = z.infer<typeof modelParamsSchema>;

export const aiModelSchema = z
  .strictObject({
    id: uuidSchema.describe('模型标识（UUID）'),
    name: modelNameSchema,
    providerId: providerIdSchema,
    modelKey: modelKeySchema,
    maxOutputTokens: maxOutputTokensSchema,
    scope: modelScopeSchema,
    users: z
      .array(modelUserSchema)
      .describe('已授权用户；scope 为 all 时为空数组'),
    enabled: z.boolean().describe('是否启用'),
    isDefault: z.boolean().describe('是否为唯一默认模型'),
    isTranslationDefault: z
      .boolean()
      .optional()
      .describe('是否为平台指定的思考摘要翻译模型'),
    lastTestStatus: modelTestStatusSchema,
    lastTestAt: isoDateTimeSchema
      .nullable()
      .describe('最近一次连通测试时间（ISO 8601 字符串）；未测试时为 null'),
    lastTestLatencyMs: z
      .int()
      .nonnegative()
      .nullable()
      .describe('最近一次连通测试耗时（非负整数毫秒）；未测试时为 null'),
    lastTestError: z
      .string()
      .min(1)
      .max(MODEL_TEST_ERROR_MAX)
      .nullable()
      .describe('最近一次测试失败的安全原因；无失败时为 null'),
  })
  .superRefine(refineModelScopeUsers)
  .describe('模型管理记录');
export type AiModel = z.infer<typeof aiModelSchema>;

export const aiModelListSchema = z
  .strictObject({
    list: z.array(aiModelSchema).describe('模型列表'),
  })
  .describe('模型管理列表');
export type AiModelList = z.infer<typeof aiModelListSchema>;

export const createAiModelSchema = z
  .strictObject({
    name: modelNameSchema,
    providerId: providerIdSchema,
    modelKey: modelKeySchema,
    maxOutputTokens: maxOutputTokensSchema,
    scope: modelScopeSchema,
    userIds: modelUserIdsSchema,
  })
  .superRefine(refineModelScopeUserIds)
  .describe('创建模型配置；连接和模型标识仅在创建时提交');
export type CreateAiModelDto = z.infer<typeof createAiModelSchema>;

export const updateAiModelSchema = z
  .strictObject({
    name: modelNameSchema,
    maxOutputTokens: maxOutputTokensSchema,
    scope: modelScopeSchema,
    userIds: modelUserIdsSchema,
  })
  .superRefine(refineModelScopeUserIds)
  .describe('更新模型名称、上限与授权；不包含连接和模型标识');
export type UpdateAiModelDto = z.infer<typeof updateAiModelSchema>;

export const setAiModelEnabledSchema = z
  .strictObject({
    enabled: z.boolean().describe('是否启用模型'),
  })
  .describe('启用或停用模型');
export type SetAiModelEnabledDto = z.infer<typeof setAiModelEnabledSchema>;
