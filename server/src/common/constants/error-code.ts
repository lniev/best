import { ErrorCode } from '@best/contracts';
import { HttpStatus } from '@nestjs/common';

export interface ErrorDefinition {
  readonly status: HttpStatus;
  readonly message: string;
}

export const errorDefinitions = {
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
} as const satisfies Record<ErrorCode, ErrorDefinition>;
