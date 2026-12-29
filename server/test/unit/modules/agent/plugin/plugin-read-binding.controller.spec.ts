import { randomUUID } from 'node:crypto';
import { ErrorCode } from '@best/contracts';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import { JwtAuthGuard } from '../../../../../src/modules/auth/jwt-auth.guard.js';
import { PluginGuard } from '../../../../../src/modules/agent/plugin/plugin-http.js';
import { PluginReadBindingController } from '../../../../../src/modules/agent/plugin/plugin-read-binding.controller.js';

const installationId = randomUUID();
const prefix = `/api/agent/plugins/v2/${installationId}/read/`;
const guards = Reflect.getMetadata(
  GUARDS_METADATA,
  PluginReadBindingController,
) as (new () => CanActivate)[];

function check(path: string, headers: Record<string, string> = {}, copies = 1) {
  const type = headers['content-type'] ?? 'application/json';
  const request = {
    originalUrl: path,
    params: { installationId },
    headers: { 'content-type': type, ...headers },
    headersDistinct: {
      'content-type': Array.from({ length: copies }, () => type),
    },
  };
  return new guards[2]().canActivate({
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext);
}
describe('plugin read binding HTTP boundary', () => {
  it('runs after JWT and the fixed plugin login guard', () => {
    expect(guards.slice(0, 2)).toEqual([JwtAuthGuard, PluginGuard]);
  });
  it.each(['options', 'bind', 'unbind'])(
    'allows canonical UTF-8 JSON for %s',
    (action) => {
      expect(
        check(prefix + action, {
          'content-type': 'application/json; charset="utf-8"',
        }),
      ).toBe(true);
    },
  );
  it.each([
    'Options',
    'options/',
    'options?x=1',
    'app/input',
    '%62ind',
    'unbind/extra',
  ])('rejects route variant %s', (suffix) => {
    expect(() => check(prefix + suffix)).toThrow(
      new BusinessException(ErrorCode.INVALID_PARAMS),
    );
  });
  it('rejects encoded and repeated content headers', () => {
    for (const key of ['content-encoding', 'content-transfer-encoding'])
      expect(() => check(prefix + 'bind', { [key]: 'binary' })).toThrow(
        BusinessException,
      );
    expect(() => check(prefix + 'options', {}, 2)).toThrow(BusinessException);
    expect(() =>
      check(prefix + 'unbind', {
        'content-type': 'application/json; charset=utf-16',
      }),
    ).toThrow(BusinessException);
  });
});
