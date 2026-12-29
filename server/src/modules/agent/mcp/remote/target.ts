import { isIP } from 'node:net';
import { mcpRemoteCreateSchema } from '@best/contracts';
import { McpClientError } from '@best/mcp-client';

const localNames =
  /(?:^|\.)(?:localhost|local|internal|intranet|lan|home|corp|arpa|onion|invalid|test|example|localdomain|alt|svc)$/;
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function publicHost(name: string) {
  const parts = name.split('.');
  return (
    name.length <= 253 &&
    parts.length >= 2 &&
    parts.every((part) => label.test(part)) &&
    /^[a-z]/.test(parts.at(-1)!) &&
    !localNames.test(name) &&
    !isIP(name)
  );
}

// Keep the reviewed authority and path byte-for-byte. In particular, do not
// let WHATWG parsing rewrite numeric hosts, escaping, userinfo or dot segments.
export function remoteTarget(endpoint: string, credential?: string) {
  if (
    !mcpRemoteCreateSchema.shape.endpoint.safeParse(endpoint).success ||
    !mcpRemoteCreateSchema.shape.credential.safeParse(credential).success
  ) {
    throw new McpClientError('invalid');
  }
  const { hostname, pathname } = new URL(endpoint);
  const match = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[a-zA-Z0-9._~/-]*)?$/.exec(
    endpoint,
  );
  if (
    !match ||
    match[1] !== hostname ||
    (match[2] ?? '/') !== pathname ||
    pathname.includes('//') ||
    !publicHost(hostname)
  ) {
    throw new McpClientError('invalid');
  }
  return Object.freeze({ hostname, pathname, credential });
}

export type RemoteTarget = ReturnType<typeof remoteTarget>;
