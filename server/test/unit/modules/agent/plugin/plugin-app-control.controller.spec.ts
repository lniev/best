import { randomUUID } from 'node:crypto';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../../../../../src/modules/auth/jwt-auth.guard.js';
import { PluginGuard } from '../../../../../src/modules/agent/plugin/plugin-http.js';
import { PluginAppControlController } from '../../../../../src/modules/agent/plugin/plugin-app-control.controller.js';
import {
  appStreamSchema,
  appControlSchema,
} from '../../../../../src/modules/agent/plugin/plugin-app-gateway.js';

const opening = {
  installationId: randomUUID(),
  revisionId: randomUUID(),
  expectedVersion: 2,
  viewId: 'month',
};
const target = {
  installationId: opening.installationId,
  revisionId: opening.revisionId,
  version: 2,
  viewId: 'month',
  packageDigest: 'a'.repeat(64),
  userId: 5,
};
const activate = { kind: 'activate', target, challenge: randomUUID() };
const action = {
  kind: 'action',
  request: randomUUID(),
  challenge: randomUUID(),
  intent: {
    kind: 'decide',
    installationId: opening.installationId,
    body: {
      requestId: randomUUID(),
      phase: 'invoke',
      decision: 'allow',
      approvalId: randomUUID(),
      callId: randomUUID(),
    },
  },
};

describe('app authentication endpoints', () => {
  it('requires both the original bearer and the active plugin login', () => {
    expect(
      Reflect.getMetadata(GUARDS_METADATA, PluginAppControlController),
    ).toEqual([expect.any(Function), JwtAuthGuard, PluginGuard]);
  });
  it('accepts the resource selector, exact display target and strict M7 action only', () => {
    expect(appStreamSchema.parse(opening)).toEqual(opening);
    expect(appControlSchema.parse(activate)).toEqual(activate);
    expect(appControlSchema.parse(action)).toEqual(action);
  });
  it.each(['instanceId', 'sessionId', 'userId', 'kind', 'credential', 'proof'])(
    'forbids a self-asserted %s on open',
    (key) => {
      expect(
        appStreamSchema.safeParse({ ...opening, [key]: 'forged' }).success,
      ).toBe(false);
    },
  );
  it('never accepts resources, extra arguments, output or a chat approval on the control path', () => {
    expect(
      appControlSchema.safeParse({
        ...activate,
        target: { ...target, files: [] },
      }).success,
    ).toBe(false);
    for (const patch of [
      { arguments: {} },
      { output: {} },
      { phase: 'release' },
      { modelId: randomUUID() },
    ]) {
      expect(
        appControlSchema.safeParse({
          ...action,
          intent: {
            ...action.intent,
            body: { ...action.intent.body, ...patch },
          },
        }).success,
      ).toBe(false);
    }
  });
});
