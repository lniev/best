import { describe, expect, it } from 'vitest';
import { generationError } from '../../../../../src/modules/agent/chat/generation-error.js';

describe('generationError', () => {
  it('keeps legacy messages for skill and permission errors', () => {
    expect(generationError('skill-limit')).toBe('技能内容过长，请精简后重试');
    expect(generationError('skill-unavailable')).toBe(
      '技能不可用或已变更，请重新选择',
    );
    expect(generationError('tool-denied')).toBe(
      '工具或历史数据暂不可用，请重新确认权限',
    );
  });

  it('returns a fixed message for unknown or prototype reasons', () => {
    expect(generationError('unknown-detail: secret')).toBe('回答生成失败');
    expect(generationError('toString')).toBe('回答生成失败');
  });
});
