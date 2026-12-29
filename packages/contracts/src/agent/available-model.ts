import { z } from 'zod';
import { uuidSchema } from './shared.js';

export const cloudReasoningEffortSchema = z.enum([
  'none',
  'low',
  'high',
  'max',
]);
export type CloudReasoningEffort = z.infer<typeof cloudReasoningEffortSchema>;

export const availableModelSchema = z
  .strictObject({
    id: uuidSchema.describe('模型标识（UUID）'),
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .describe('模型显示名称，去除首尾空白后 1–100 个字符'),
    isDefault: z.boolean().describe('是否为平台默认模型'),
    isPredictionDefault: z
      .boolean()
      .optional()
      .describe('是否为当前账号可用的默认预测模型，未标记时不自动使用'),
    reasoningEfforts: z
      .array(cloudReasoningEffortSchema)
      .min(1)
      .max(4)
      .optional()
      .describe('可选的推理强度列表；不支持推理强度时省略'),
  })
  .describe('当前用户可用模型摘要，不包含服务商、凭据或真实模型标识');
export type AvailableModel = z.infer<typeof availableModelSchema>;

export const availableModelListSchema = z
  .strictObject({
    list: z.array(availableModelSchema).describe('当前用户可用的已启用模型'),
  })
  .describe('当前用户可用模型列表');
export type AvailableModelList = z.infer<typeof availableModelListSchema>;

export const translationModelSchema = z.strictObject({
  model: availableModelSchema
    .pick({ id: true, name: true })
    .nullable()
    .describe('当前用户可用的思考摘要翻译模型，未设置、已停用、缺少凭据或无权限时为 null'),
});
export type TranslationModel = z.infer<typeof translationModelSchema>;
