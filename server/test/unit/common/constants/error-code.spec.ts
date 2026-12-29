import { ErrorCode } from '@best/contracts';
import { HttpStatus } from '@nestjs/common';
import { errorDefinitions } from '../../../../src/common/constants/error-code.js';

const expectedDefinitions: Record<
  ErrorCode,
  { readonly status: HttpStatus; readonly message: string }
> = {
  [ErrorCode.INVALID_PARAMS]: {
    status: HttpStatus.BAD_REQUEST,
    message: '请求参数校验失败',
  },
  [ErrorCode.FORBIDDEN]: {
    status: HttpStatus.FORBIDDEN,
    message: '无操作权限',
  },
  [ErrorCode.NOT_FOUND]: {
    status: HttpStatus.NOT_FOUND,
    message: '资源不存在',
  },
  [ErrorCode.TOO_MANY_REQUESTS]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    message: '请求过于频繁',
  },
  [ErrorCode.CONFLICT]: {
    status: HttpStatus.CONFLICT,
    message: '资源冲突',
  },
  [ErrorCode.PLUGIN_TASK_BUSY]: {
    status: HttpStatus.CONFLICT,
    message:
      '此插件最近有任务在用，可能来自其他设备。任务结束后可能还需等待约 15 秒，请稍后重新确认升级。',
  },
  [ErrorCode.INTERNAL_ERROR]: {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    message: '系统内部错误',
  },
  [ErrorCode.INVALID_CREDENTIALS]: {
    status: HttpStatus.UNAUTHORIZED,
    message: '用户名或密码错误',
  },
  [ErrorCode.TOKEN_INVALID]: {
    status: HttpStatus.UNAUTHORIZED,
    message: '无效令牌',
  },
  [ErrorCode.TOKEN_EXPIRED]: {
    status: HttpStatus.UNAUTHORIZED,
    message: '令牌过期',
  },
  [ErrorCode.UNAUTHORIZED]: {
    status: HttpStatus.UNAUTHORIZED,
    message: '未提供登录凭证',
  },
};

describe('ErrorCode', () => {
  it('declares the supported codes in spec order', () => {
    const members = Object.entries(ErrorCode).filter(([key]) =>
      Number.isNaN(Number(key)),
    );
    expect(members).toEqual([
      ['INVALID_PARAMS', 10001],
      ['FORBIDDEN', 10002],
      ['NOT_FOUND', 10003],
      ['TOO_MANY_REQUESTS', 10004],
      ['CONFLICT', 10005],
      ['INTERNAL_ERROR', 90001],
      ['INVALID_CREDENTIALS', 20001],
      ['TOKEN_INVALID', 20002],
      ['TOKEN_EXPIRED', 20003],
      ['UNAUTHORIZED', 20004],
      ['PLUGIN_TASK_BUSY', 40001],
    ]);
  });

  it('maps every supported code to its HTTP status and message', () => {
    expect(errorDefinitions).toEqual(expectedDefinitions);
    for (const definition of Object.values(expectedDefinitions)) {
      expect(definition.message.length).toBeGreaterThan(0);
    }
  });

  it('keeps only supported codes and reserves the admin range', () => {
    const registered = Object.keys(errorDefinitions).map(Number);
    const enumValues = Object.values(ErrorCode).filter(
      (value): value is ErrorCode => typeof value === 'number',
    );

    expect(registered).toHaveLength(11);
    expect(new Set(registered)).toEqual(new Set(enumValues));
    expect(registered.filter((code) => code >= 30000 && code < 50000)).toEqual([
      ErrorCode.PLUGIN_TASK_BUSY,
    ]);
  });
});
