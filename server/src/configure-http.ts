import {
  CLOUD_CHAT_MAX_BYTES,
  ErrorCode,
  PLUGIN_UPLOAD_JSON_BYTES,
  pluginParamsSchema,
  skillIdSchema,
} from '@best/contracts';
import {
  ExpressAdapter,
  type NestExpressApplication,
} from '@nestjs/platform-express';
import type { Request } from 'express';
import { API_PREFIX } from './api.module.js';
import { BusinessException } from './common/exceptions/business.exception.js';
import { mcpNoStore } from './modules/agent/mcp/management/mcp-management-http.js';
import { pluginNoStore } from './modules/agent/plugin/plugin-http.js';

const skills = `/${API_PREFIX}/agent/skills`;
const plugins = `/${API_PREFIX}/agent/plugins`;
const agentFiles = `/${API_PREFIX}/agent/files`;
const temporaryMessages = `/${API_PREFIX}/agent/temporary-messages`;
const computerUse = `/${API_PREFIX}/agent/computer-use`;
const computerUseReply = `${computerUse}/reply`;
const cloudChatRoute =
  /^\/api\/agent\/(?:conversations\/[a-fA-F0-9-]{36}\/messages|temporary-messages)$/;
const packageWriteRoute = new RegExp(
  `^${plugins}/(?:(v2/)?(?:packages|([^/]+)/upgrade)|([^/]+)/task-lease)/?$`,
  'i',
);
const jsonType =
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

function isPluginUpload(request: Request) {
  if (request.method !== 'POST') return false;
  // Match Express's loose routes first. Even a small alias must not fall
  // through to the default parser and reach an upload handler.
  const match = packageWriteRoute.exec(request.path);
  if (!match) return false;
  const [, v2, upgradeId, leaseId] = match;
  const installationId = upgradeId ?? leaseId;
  const base = v2 ? `${plugins}/v2` : plugins;
  const canonical = leaseId
    ? `${plugins}/${leaseId}/task-lease`
    : upgradeId
      ? `${base}/${upgradeId}/upgrade`
      : `${base}/packages`;
  if (
    request.originalUrl !== canonical ||
    (installationId &&
      !pluginParamsSchema.safeParse({ installationId }).success) ||
    request.headersDistinct['content-type']?.length !== 1 ||
    !jsonType.test(request.headers['content-type'] ?? '') ||
    request.headers['content-encoding'] !== undefined ||
    request.headers['content-transfer-encoding'] !== undefined
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  // Lease renewal uses strict JSON too, but only the ordinary body budget.
  return !leaseId;
}

function isSkillWrite(request: Request) {
  const path = request.path.replace(/\/$/, '');
  if (request.method === 'POST') return path === skills;
  return (
    request.method === 'PATCH' &&
    path.startsWith(skills + '/') &&
    skillIdSchema.safeParse(path.slice(skills.length + 1)).success
  );
}

export function configureHttp(app: NestExpressApplication) {
  app.setGlobalPrefix(API_PREFIX);
  app.use(`/${API_PREFIX}/agent/mcp`, mcpNoStore);
  app.use(plugins, pluginNoStore);
  app.use([agentFiles, temporaryMessages, computerUse], mcpNoStore);
  app.enableCsrfProtection();
  app.use('/api/agent/automations', mcpNoStore);

  // Capture bytes only on device-bound sends. In particular, keep raw login
  // passwords and connection credentials out of unrelated request objects.
  const adapter = app.getHttpAdapter();
  if (adapter instanceof ExpressAdapter) {
    adapter.useBodyParser('json', true, {
      inflate: false,
      type: (incoming) => {
        const request = incoming as Request;
        return (
          request.method === 'POST' &&
          request.headers['x-best-device-proof'] !== undefined &&
          /^\/api\/agent\/conversations\/[a-fA-F0-9-]{36}\/messages$/.test(
            request.originalUrl,
          ) &&
          request.is('application/json')
        );
      },
    });
  }

  app.useBodyParser('json', {
    limit: PLUGIN_UPLOAD_JSON_BYTES,
    inflate: false,
    type: (incoming) => isPluginUpload(incoming as Request),
  });

  // Only canonical, ordinary chat accepts attachment-sized JSON. Device proof
  // requests must remain on their existing raw-byte parser and body budget.
  app.useBodyParser('json', {
    limit: CLOUD_CHAT_MAX_BYTES,
    inflate: false,
    type: (incoming) => {
      const request = incoming as Request;
      return (
        request.method === 'POST' &&
        request.headers['x-best-device-proof'] === undefined &&
        cloudChatRoute.test(request.originalUrl) &&
        request.is('application/json')
      );
    },
  });

  // Only the canonical reply action accepts an 8 MiB screenshot result.
  // The body parser only selects this parsing budget; authentication is
  // handled later by the controller.
  app.useBodyParser('json', {
    limit: 8 * 1024 * 1024,
    inflate: false,
    type: (incoming) => {
      const request = incoming as Request;
      return (
        request.method === 'POST' &&
        request.originalUrl === computerUseReply &&
        request.headers['x-best-computer-key'] !== undefined &&
        request.headers['x-best-computer-id'] !== undefined &&
        request.is('application/json')
      );
    },
  });

  // Up to 77,012 UTF-16 units across all values, six bytes per JSON
  // escape, plus keys and punctuation. Keep the larger parser route-local.
  app.useBodyParser('json', {
    limit: 480 * 1024,
    type: (incoming) => {
      const request = incoming as Request;
      return isSkillWrite(request) && request.is('application/json');
    },
  });
  // Nest skips its default jsonParser once a parser by that name exists.
  // Already-consumed requests are skipped by Express.
  app.useBodyParser('json', {
    limit: '2mb',
    inflate: false,
    type: (incoming) => {
      const request = incoming as Request;
      if (
        request.method === 'PUT' &&
        request.originalUrl === '/api/agent/resource-space/catalog'
      ) {
        return Boolean(request.is('application/json'));
      }
      if (
        request.method === 'POST' &&
        request.originalUrl === '/api/agent/resource-space/pages'
      ) {
        return Boolean(request.is('application/json'));
      }
      return false;
    },
  });
  app.useBodyParser('json', {
    limit: CLOUD_CHAT_MAX_BYTES,
    inflate: false,
    type: (incoming) => {
      const request = incoming as Request;
      if (
        request.method === 'POST' &&
        request.originalUrl === '/api/agent/resource-space/uploads'
      ) {
        return Boolean(request.is('application/json'));
      }
      return false;
    },
  });
  // 设备可提交至多 60,000 字的报告。较大的请求体只用于这个固定入口。
  app.useBodyParser('json', {
    limit: 420 * 1024,
    inflate: false,
    type: (incoming) => {
      const request = incoming as Request;
      return (
        request.method === 'POST' &&
        request.originalUrl === '/api/agent/automations/device' &&
        Boolean(request.is('application/json'))
      );
    },
  });
  app.useBodyParser('json');
}
