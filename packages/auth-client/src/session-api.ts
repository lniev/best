import {
  ErrorCode,
  errorResponseSchema,
  loginResponseSchema,
  successResponseSchema,
  type LoginDto,
  type LoginResponse,
} from '@best/contracts';
import { z } from 'zod';

const sessionSchema = successResponseSchema(loginResponseSchema);
const logoutSchema = successResponseSchema(z.null());

export async function unauthorizedCode(response: Response) {
  if (response.status !== 401) return;
  const parsed = errorResponseSchema.safeParse(await response.json().catch(() => null));
  return parsed.data?.code;
}

export function isInvalid(code: ErrorCode | undefined) {
  return code === ErrorCode.TOKEN_INVALID || code === ErrorCode.UNAUTHORIZED;
}

async function post(action: string, input?: LoginDto) {
  return fetch(new URL('/api/auth/' + action, window.location.origin), {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15_000),
    headers: input && { 'Content-Type': 'application/json' },
    body: input && JSON.stringify(input),
  });
}

export async function signIn(input: LoginDto) {
  const response = await post('login', input);
  if (response.status === 429) throw new SessionError('登录过于频繁，请稍后再试');
  if ((await unauthorizedCode(response)) === ErrorCode.INVALID_CREDENTIALS) {
    throw new SessionError('账号或密码错误');
  }
  return readSession(response);
}

export async function refresh(): Promise<LoginResponse | null> {
  const response = await post('refresh');
  const code = await unauthorizedCode(response);
  if (isInvalid(code) || code === ErrorCode.TOKEN_EXPIRED) return null;
  return readSession(response);
}

async function readSession(response: Response) {
  if (!response.ok) throw new SessionError('暂时无法验证登录状态，请稍后重试');
  return sessionSchema.parse(await response.json()).data;
}

export async function signOut() {
  const response = await post('logout');
  if (!response.ok) throw new SessionError('退出失败，请稍后重试');
  logoutSchema.parse(await response.json());
}

// Only messages authored by the client may reach the login UI.
export class SessionError extends Error {}
