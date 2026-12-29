import { randomBytes } from 'node:crypto';
import {
  errorResponseSchema,
  loginResponseSchema,
  loginSchema,
  successResponseSchema,
} from '@best/contracts';
import {
  Controller,
  Get,
  type INestApplication,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { z } from 'zod';
import { API_PREFIX } from '../src/api.module.js';
import { AppModule } from '../src/app.module.js';
import { PrismaService } from '../src/database/prisma.service.js';
import { AuthSessionService } from '../src/modules/auth/auth-session.service.js';
import { AuthModule } from '../src/modules/auth/auth.module.js';
import { JwtAuthGuard } from '../src/modules/auth/jwt-auth.guard.js';
import { PasswordService } from '../src/modules/auth/password.service.js';

describe('JWT configuration', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([undefined, '    ', 'too-short'])(
    'rejects a missing or weak signing secret',
    async (secret) => {
      vi.stubEnv('JWT_SECRET', secret);
      const module = Test.createTestingModule({ imports: [AuthModule] })
        .overrideProvider(PrismaService)
        .useValue({});
      await expect(module.compile()).rejects.toThrow('JWT_SECRET');
    },
  );
});

@Controller('protected-fixture')
class ProtectedFixture {
  @Get()
  @UseGuards(JwtAuthGuard)
  subject(@Req() req: { user: { sub: string } }) {
    return req.user;
  }
}

describe('Authentication (HTTP, stubbed Prisma)', () => {
  const findUnique = vi.fn();
  const sessions = {
    create: vi.fn<AuthSessionService['create']>(),
    rotate: vi.fn<AuthSessionService['rotate']>(),
    revoke: vi.fn<AuthSessionService['revoke']>(),
  };
  const id = '66e83320-4769-4c85-83b8-b6923f35f992';
  const expiresAt = new Date(Date.now() + 60_000);
  const secret = randomBytes(32).toString('hex');
  const password = '  CaseSensitive' + 'x'.repeat(80) + '  ';
  let passwordHash: string;
  let app: INestApplication<App>;

  beforeAll(async () => {
    passwordHash = await new PasswordService().hash(password);
  });

  beforeEach(async () => {
    vi.stubEnv('JWT_SECRET', secret);
    vi.stubEnv('NODE_ENV', 'test');
    sessions.create
      .mockReset()
      .mockResolvedValue({ id, refreshToken: 'initial', expiresAt });
    sessions.rotate.mockReset().mockResolvedValue('invalid');
    sessions.revoke.mockReset().mockResolvedValue(undefined);
    findUnique
      .mockReset()
      .mockResolvedValue({ id: 42, isActive: true, passwordHash });
    const module = await Test.createTestingModule({
      imports: [AppModule, AuthModule],
      controllers: [ProtectedFixture],
    })
      .overrideProvider(PrismaService)
      .useValue({ user: { findUnique } })
      .overrideProvider(AuthSessionService)
      .useValue(sessions)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix(API_PREFIX);
    app.enableCsrfProtection();
    await app.init();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await app.close();
  });

  function login(body: object) {
    return request(app.getHttpServer()).post('/api/auth/login').send(body);
  }

  function protectedRoute() {
    return request(app.getHttpServer()).get('/api/protected-fixture');
  }

  function refresh() {
    return request(app.getHttpServer()).post('/api/auth/refresh');
  }

  function logout() {
    return request(app.getHttpServer()).post('/api/auth/logout');
  }

  function expectError(body: unknown, code: number, message: string) {
    expect(errorResponseSchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      code,
      message,
      data: null,
      requestId: expect.any(String),
    });
  }

  it('documents cookie authentication, success envelopes and business codes', () => {
    const { paths } = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().addCookieAuth('best_refresh').build(),
    );
    const login = paths['/api/auth/login'].post!;
    const refresh = paths['/api/auth/refresh'].post!;
    const logout = paths['/api/auth/logout'].post!;
    expect(refresh.security).toEqual([{ cookie: [] }]);
    expect(refresh.requestBody).toBeUndefined();
    expect(logout.security).toEqual([{ cookie: [] }, {}]);
    expect(logout.requestBody).toBeUndefined();
    for (const operation of [login, refresh, logout]) {
      expect(operation.responses[200]).toMatchObject({
        headers: { 'Set-Cookie': { schema: { type: 'string' } } },
      });
    }
    expect(refresh.responses[401]).toMatchObject({
      content: {
        'application/json': {
          schema: { properties: { code: { enum: [20004, 20002, 20003] } } },
        },
      },
    });
    expect(login.operationId).toBe('login');
    expect(login.requestBody).toMatchObject({
      required: true,
      content: {
        'application/json': {
          schema: z.toJSONSchema(loginSchema, {
            target: 'openapi-3.0',
            io: 'input',
          }),
        },
      },
    });
    const responseSchema = (status: number, operation = login) => {
      const response = operation.responses[status];
      if (response && 'content' in response) {
        return response.content?.['application/json'].schema;
      }
    };
    expect(responseSchema(200, refresh)).toEqual(responseSchema(200));
    expect(responseSchema(200, logout)).toEqual(
      z.toJSONSchema(successResponseSchema(z.null()), {
        target: 'openapi-3.0',
      }),
    );
    expect(responseSchema(200)).toEqual(
      z.toJSONSchema(successResponseSchema(loginResponseSchema), {
        target: 'openapi-3.0',
      }),
    );
    for (const [status, code] of [
      [400, 10001],
      [401, 20001],
      [403, 10002],
      [429, 10004],
      [500, 90001],
    ]) {
      expect(responseSchema(status)).toMatchObject({
        properties: {
          code: { type: 'number', enum: [code] },
          message: { type: 'string' },
          data: { nullable: true, enum: [null] },
          requestId: { type: 'string' },
        },
      });
    }
    expect(responseSchema(400)).toMatchObject({
      properties: {
        errors: {
          type: 'array',
          items: {
            properties: {
              field: { type: 'string' },
              message: { type: 'string' },
            },
            required: ['field', 'message'],
          },
        },
      },
    });
  });

  it('normalizes only the username and issues a 15-minute bearer token', async () => {
    const { body, headers } = await login({ username: '  ALIce  ', password })
      .expect(200)
      .expect('X-RateLimit-Limit', '10')
      .expect('Cache-Control', 'no-store');
    expect(sessions.create).toHaveBeenCalledExactlyOnceWith(42);
    expect(headers['set-cookie']).toEqual([
      `best_refresh=initial; Path=/api/auth; Expires=${expiresAt.toUTCString()}; HttpOnly; SameSite=Strict`,
    ]);
    expect(findUnique).toHaveBeenCalledWith({
      where: { username: 'alice' },
      select: { id: true, passwordHash: true, isActive: true },
    });
    const { data, ...envelope } =
      successResponseSchema(loginResponseSchema).parse(body);
    expect(envelope).toEqual({
      code: 0,
      message: '登录成功',
      requestId: expect.any(String),
    });
    expect(Object.keys(body).sort()).toEqual([
      'code',
      'data',
      'message',
      'requestId',
    ]);
    expect(Object.keys(body.data).sort()).toEqual([
      'accessToken',
      'expiresIn',
      'tokenType',
      'user',
    ]);
    expect(Object.keys(body.data.user).sort()).toEqual(['id', 'username']);
    const { accessToken, ...result } = data;
    expect(result).toEqual({
      tokenType: 'Bearer',
      expiresIn: 900,
      user: { id: 42, username: 'alice' },
    });
    const claims = new JwtService({ secret }).verify(accessToken, {
      algorithms: ['HS256'],
    });
    expect(claims).toEqual({
      sub: '42',
      sid: id,
      iat: expect.any(Number),
      exp: expect.any(Number),
    });
    expect(claims.exp - claims.iat).toBe(900);
    const protectedResponse = await protectedRoute()
      .set('Authorization', 'Bearer ' + accessToken)
      .expect(200);
    expect(protectedResponse.body.data).toEqual({ sub: '42' });
  });

  it('replaces only the cookie login after successful authentication', async () => {
    await login({ username: 'alice', password: 'wrong' })
      .set('Cookie', 'best_refresh=previous')
      .expect(401);
    expect(sessions.revoke).not.toHaveBeenCalled();
    await login({ username: 'alice', password })
      .set('Cookie', 'best_refresh=previous')
      .expect(200);
    expect(sessions.revoke).toHaveBeenCalledExactlyOnceWith('previous');
  });

  it('revokes only the undelivered credential when signing fails', async () => {
    vi.spyOn(app.get(JwtService), 'signAsync').mockRejectedValueOnce(
      new Error('unavailable'),
    );
    const failed = await login({ username: 'alice', password })
      .set('Cookie', 'best_refresh=previous')
      .expect(500);
    expect(failed.headers['set-cookie']).toBeUndefined();
    expect(sessions.revoke).toHaveBeenCalledExactlyOnceWith('initial');
  });

  it('keeps ordinary guarded routes available to legacy access tokens', async () => {
    const legacy = app.get(JwtService).sign({ sub: '42' });
    const result = await protectedRoute()
      .set('Authorization', 'Bearer ' + legacy)
      .expect(200);
    expect(result.body.data).toEqual({ sub: '42' });
  });

  it('rejects missing, empty or non-string credentials before lookup', async () => {
    for (const [input, field] of [
      [{ username: 'alice' }, 'password'],
      [{ password }, 'username'],
      [{ username: '    ', password }, 'username'],
      [{ username: 'alice', password: '' }, 'password'],
      [{ username: 1, password }, 'username'],
      [{ username: 'alice', password: true }, 'password'],
    ] as const) {
      const { body } = await login(input).expect(400);
      expect(errorResponseSchema.safeParse(body).success).toBe(true);
      expect(body).toEqual({
        code: 10001,
        message: '请求参数校验失败',
        data: null,
        requestId: expect.any(String),
        errors: [{ field, message: expect.any(String) }],
      });
      expect(JSON.stringify(body).includes(password)).toBe(false);
    }
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('verifies all credentials and gives identical responses for misses, disabled users and wrong passwords', async () => {
    const passwords = app.get(PasswordService);
    const verify = vi.spyOn(passwords, 'verify');
    const sign = vi.spyOn(app.get(JwtService), 'signAsync');
    const username = 'alice';
    const requestIds = new Set<string>();
    async function expectRejected(input: string) {
      const { body } = await login({ username, password: input }).expect(401);
      expectError(body, 20001, '用户名或密码错误');
      requestIds.add(body.requestId);
    }
    await expectRejected(password.trim());
    await expectRejected(password.toLowerCase());
    await expectRejected(password + '!');
    findUnique.mockResolvedValueOnce({ id: 42, isActive: false, passwordHash });
    await expectRejected(password);
    findUnique.mockResolvedValue(null);
    await expectRejected(password);
    // Even a match against the precomputed dummy hash cannot issue a token.
    verify.mockResolvedValueOnce(true);
    await expectRejected(password);
    expect(requestIds.size).toBe(6);
    expect(verify).toHaveBeenCalledTimes(6);
    const dummyHash = verify.mock.calls[4][0];
    expect(dummyHash.startsWith('$argon2id$')).toBe(true);
    expect(dummyHash === passwordHash).toBe(false);
    expect(dummyHash === verify.mock.calls[5][0]).toBe(true);
    expect(sign).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('rotates the cookie without bearer authentication and keeps the absolute expiry', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    sessions.rotate.mockResolvedValueOnce({
      id,
      refreshToken: 'rotated',
      expiresAt,
      user: { id: 42, username: 'alice' },
    });
    const result = await refresh()
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Authorization', 'Bearer invalid')
      .set('Cookie', 'other=ignored; best_refresh=initial')
      .expect(200)
      .expect('Cache-Control', 'no-store');
    expect(sessions.rotate).toHaveBeenCalledExactlyOnceWith('initial');
    expect(result.headers['set-cookie']).toEqual([
      `best_refresh=rotated; Path=/api/auth; Expires=${expiresAt.toUTCString()}; HttpOnly; Secure; SameSite=Strict`,
    ]);
    const { data } = successResponseSchema(loginResponseSchema.strict()).parse(
      result.body,
    );
    expect(data.user).toEqual({ id: 42, username: 'alice' });
    expect(app.get(JwtService).verify(data.accessToken)).toMatchObject({
      sub: '42',
      sid: id,
    });
    await protectedRoute()
      .set('Authorization', 'Bearer ' + data.accessToken)
      .expect(200);
    expect(result.text.includes('rotated')).toBe(false);
  });

  it('revokes an undeliverable rotation if signing fails', async () => {
    sessions.rotate.mockResolvedValueOnce({
      id,
      refreshToken: 'rotated',
      expiresAt,
      user: { id: 42, username: 'alice' },
    });
    vi.spyOn(app.get(JwtService), 'signAsync').mockRejectedValueOnce(
      new Error('unavailable'),
    );
    const failed = await refresh()
      .set('Cookie', 'best_refresh=initial')
      .expect(500);
    expect(failed.headers['set-cookie']).toBeUndefined();
    expect(sessions.revoke).toHaveBeenCalledExactlyOnceWith('rotated');
  });

  it('never sets a cookie on refresh failures or accepts a credential from the body', async () => {
    const missing = await refresh()
      .send({ refreshToken: 'initial' })
      .expect(401);
    expectError(missing.body, 20004, '未提供登录凭证');
    expect(sessions.rotate).not.toHaveBeenCalled();
    sessions.rotate.mockResolvedValueOnce('expired');
    const expired = await refresh()
      .set('Cookie', 'best_refresh=old')
      .expect(401);
    expectError(expired.body, 20003, '令牌过期');
    const stale = await refresh()
      .set('Cookie', 'best_refresh=spent')
      .expect(401);
    expectError(stale.body, 20002, '无效令牌');
    sessions.rotate.mockRejectedValueOnce(new Error('private'));
    const failed = await refresh()
      .set('Cookie', 'best_refresh=initial')
      .expect(500);
    expectError(failed.body, 90001, '系统内部错误');
    for (const result of [missing, expired, stale, failed]) {
      expect(result.headers['set-cookie']).toBeUndefined();
    }
  });

  it('clears the same cookie on logout even if it is absent', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    for (const call of [
      logout().set('Cookie', 'best_refresh=current'),
      logout(),
    ]) {
      const result = await call.expect(200).expect('Cache-Control', 'no-store');
      expect(result.body).toEqual({
        code: 0,
        message: '退出成功',
        data: null,
        requestId: expect.any(String),
      });
      expect(result.headers['set-cookie']).toEqual([
        'best_refresh=; Path=/api/auth; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict',
      ]);
    }
    expect(sessions.revoke).toHaveBeenCalledExactlyOnceWith('current');
  });

  it('rejects cross-origin browser requests before changing any session', async () => {
    for (const call of [
      login({ username: 'alice', password }).set(
        'Sec-Fetch-Site',
        'cross-site',
      ),
      refresh().set('Sec-Fetch-Site', 'same-site'),
      logout()
        .set('Origin', 'https://untrusted.example')
        .set('X-Forwarded-Host', 'untrusted.example'),
    ]) {
      const result = await call
        .set('Cookie', 'best_refresh=current')
        .expect(403);
      expectError(result.body, 10002, '无操作权限');
      expect(result.headers['set-cookie']).toBeUndefined();
    }
    expect(findUnique).not.toHaveBeenCalled();
    expect(sessions.rotate).not.toHaveBeenCalled();
    expect(sessions.revoke).not.toHaveBeenCalled();
  });

  it('rejects missing, malformed, incorrectly signed, expired and non-expiring tokens', async () => {
    const jwt = new JwtService({ secret });
    const claims = { sub: '42' };
    const missing = await protectedRoute().expect(401);
    expectError(missing.body, 20004, '未提供登录凭证');
    const expired = await protectedRoute()
      .set('Authorization', 'Bearer ' + jwt.sign(claims, { expiresIn: -1 }))
      .expect(401);
    expectError(expired.body, 20003, '令牌过期');
    for (const header of [
      'Basic credentials',
      'Bearer invalid',
      'Bearer ' + jwt.sign(claims, { secret: randomBytes(32), expiresIn: 900 }),
      'Bearer ' + jwt.sign(claims, { secret: randomBytes(32), expiresIn: -1 }),
      'Bearer ' + jwt.sign(claims),
      'Bearer ' + jwt.sign(claims, { algorithm: 'HS384', expiresIn: 900 }),
    ]) {
      const invalid = await protectedRoute()
        .set('Authorization', header)
        .expect(401);
      expectError(invalid.body, 20002, '无效令牌');
    }
  });

  it('limits only login, regardless of untrusted forwarding headers', async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    for (let i = 1; i <= 10; i++) {
      await login({})
        .set('X-Forwarded-For', '192.0.2.' + i)
        .expect(400);
    }
    clock.mockReturnValue(now + 59_999);
    const limited = await login({})
      .set('X-Forwarded-For', '192.0.2.11')
      .expect('Retry-After', '1')
      .expect(429);
    expectError(limited.body, 10004, '请求过于频繁');
    await refresh().expect(401);
    await logout().expect(200);
    await request(app.getHttpServer()).get('/api').expect(200, 'Hello World!');
    clock.mockReturnValue(now + 60_000);
    await login({}).expect(400);
  });
});
