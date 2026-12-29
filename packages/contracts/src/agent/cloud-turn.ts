import { z } from 'zod';

export const CLOUD_GENERATION_ERRORS = {
  'skill-limit': '技能内容过长，请精简后重试',
  'skill-unavailable': '技能不可用或已变更，请重新选择',
  'tool-denied': '工具或历史数据暂不可用，请重新确认权限',
  'step-limit': '本轮执行预算已用完，请缩小范围后继续',
  'tool-loop': '工具调用陷入重复循环，请调整问题或重试',
  'tool-timeout': '工具调用超时，请稍后重试',
  'tool-limit': '工具调用或数据量达到本轮上限，请缩小范围后重试',
  'tool-duplicate': '重复的工具调用已中止，请重新描述需求后重试',
  'tool-invalid': '工具调用参数无效，请检查输入后重试',
  'tool-failed': '工具执行失败，请稍后重试或更换方式',
  unavailable: '回答服务暂不可用，请稍后重试',
  upstream: '上游模型服务异常，请稍后重试',
  timeout: '回答生成超时，请稍后重试',
  'turn-timeout': '本轮回答耗时过长，请简化问题后重试',
  storage: '结果保存失败，请稍后重试',
  'file-quota': '文件库空间不足，生成文件未保存，请清理后重试',
  'context-limit': '输入超出模型上下文窗口，请精简附件、问题或工具后重试',
  'rate-limit': '请求过于频繁，请稍后再试',
} as const;

export const cloudTurnControlSchema = z.strictObject({
  assistantId: z.uuid(),
  action: z.enum(['background', 'stop']),
});
export type CloudTurnControl = z.infer<typeof cloudTurnControlSchema>;

export const cloudTurnResultSchema = z.strictObject({
  accepted: z.boolean(),
});
export type CloudTurnResult = z.infer<typeof cloudTurnResultSchema>;
