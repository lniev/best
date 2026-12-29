import { Cron } from 'croner';
import { type AutomationSpec, ErrorCode } from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';

// Croner 计算日历时间，唯一可恢复的调度游标是 subscriptions.next_run_at。
export function nextRun(spec: AutomationSpec, after: Date): Date {
  const [hour, minute] = spec.time.split(':').map(Number);
  const day =
    spec.cycle === 'daily'
      ? '*'
      : spec.cycle === 'weekdays'
        ? '1-5'
        : String(spec.weekday % 7);
  try {
    const value = new Cron([minute, hour, '*', '*', day].join(' '), {
      timezone: spec.timezone,
      paused: true,
    }).nextRun(after);
    if (value && value > after) return value;
  } catch {
    /* Invalid or unsupported timezone */
  }
  throw new BusinessException(ErrorCode.INVALID_PARAMS);
}

export const GRACE_MS = 120_000;
export const LEASE_MS = 120_000;
export const expired = (now: Date) => new Date(now.getTime() - GRACE_MS);
export const leaseExpiry = (now: Date) => new Date(now.getTime() + LEASE_MS);
