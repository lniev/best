import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { mcpRemoteCreateSchema } from '@best/contracts';
import type { McpConnection } from '../../../../generated/prisma/client.js';
import { McpCatalogError, allow, checked } from './catalog-policy.js';

export type CatalogRemoteBinding = Readonly<{
  ownerId: number;
  connectionId: string;
  serviceId: string;
  revision: number;
  endpoint: string;
  credential?: string;
}>;
type Target = Pick<
  McpConnection,
  'userId' | 'id' | 'serviceId' | 'endpoint' | 'credentialRevision'
>;

// Credential revision changes on every replacement, including clearing a token.
// Other directory revisions need no decrypt/re-encrypt cycle.
function context(row: Target) {
  return Buffer.from(
    JSON.stringify([
      'best-mcp-bearer-v1',
      row.userId,
      row.id,
      row.serviceId,
      row.endpoint,
      row.credentialRevision,
    ]),
  );
}

export class RemoteCredential {
  readonly #key?: KeyObject;
  constructor(encoded?: string) {
    if (encoded === undefined) return;
    if (typeof encoded !== 'string' || encoded.length !== 44)
      throw new McpCatalogError('unavailable');
    const raw = Buffer.from(encoded, 'base64');
    try {
      if (raw.length !== 32 || raw.toString('base64') !== encoded)
        throw new McpCatalogError('unavailable');
      this.#key = createSecretKey(raw);
    } finally {
      raw.fill(0);
    }
  }

  seal(row: Target, token?: string | null): Uint8Array<ArrayBuffer> | null {
    if (token === null || token === undefined) return null;
    if (!this.#key || !row.endpoint) throw new McpCatalogError('unavailable');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(context(row));
    const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  }

  binding(row: McpConnection): CatalogRemoteBinding {
    allow(row.endpoint && !row.deviceId && !row.deletedAt && row.enabled);
    const result = {
      ownerId: row.userId,
      connectionId: row.id,
      serviceId: row.serviceId,
      revision: row.revision,
      endpoint: row.endpoint,
    };
    if (row.credential !== null) {
      const data = row.credential;
      if (!this.#key || data.length < 29 || data.length > 4124)
        throw new McpCatalogError('unavailable');
      try {
        const decipher = createDecipheriv(
          'aes-256-gcm',
          this.#key,
          data.subarray(0, 12),
          { authTagLength: 16 },
        );
        decipher.setAAD(context(row));
        decipher.setAuthTag(data.subarray(12, 28));
        const bytes = decipher.update(data.subarray(28));
        try {
          decipher.final();
          const token = checked(
            mcpRemoteCreateSchema.shape.credential.unwrap(),
            bytes.toString('utf8'),
          );
          Object.defineProperty(result, 'credential', {
            value: token,
            enumerable: false,
          });
        } finally {
          bytes.fill(0);
        }
      } catch {
        throw new McpCatalogError('unavailable');
      }
    }
    return Object.freeze(result);
  }
}
