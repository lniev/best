import { CLOUD_GENERATION_ERRORS } from '@best/contracts';

const fallback = '回答生成失败';

export function generationError(reason: string): string {
  return Object.hasOwn(CLOUD_GENERATION_ERRORS, reason)
    ? CLOUD_GENERATION_ERRORS[reason as keyof typeof CLOUD_GENERATION_ERRORS]
    : fallback;
}
