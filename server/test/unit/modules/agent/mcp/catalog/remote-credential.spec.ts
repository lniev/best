import { randomBytes, randomUUID } from 'node:crypto';
import type { McpConnection } from '../../../../../../src/generated/prisma/client.js';
import { RemoteCredential } from '../../../../../../src/modules/agent/mcp/catalog/remote-credential.js';
import { summary } from '../../../../../../src/modules/agent/mcp/catalog/catalog-directory.js';

function target(): McpConnection {
  return {
    id: randomUUID(),
    userId: 1,
    serviceId: randomUUID(),
    label: 'Public',
    endpoint: 'https://catalog.example.org/mcp',
    revision: 4,
    credentialRevision: 2,
    enabled: true,
    credential: null,
    deviceId: null,
    profileHash: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    protocolVersion: null,
  };
}

describe('MCP credential', () => {
  const vault = new RemoteCredential(randomBytes(32).toString('base64'));
  const token = randomBytes(32).toString('base64url');
  it('keeps the token out of DTOs, object copies, JSON and plaintext storage', () => {
    const row = target();
    row.credential = vault.seal(row, token);
    expect(Buffer.from(row.credential!).includes(token)).toBe(false);
    expect(row.credential).not.toEqual(vault.seal(row, token));
    const result = vault.binding(row);
    expect(result.credential === token).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
    expect({ ...result }).not.toHaveProperty('credential');
    expect(JSON.stringify(result).includes(token)).toBe(false);
    expect(summary(row)).toMatchObject({ hasCredential: true });
    expect(summary(row)).not.toHaveProperty('credential');
    expect(summary(row)).not.toHaveProperty('endpoint');
    expect(vault.binding({ ...row, revision: 5 }).credential === token).toBe(
      true,
    );
  });

  it('does not fall back to plaintext or another application secret', () => {
    const row = target();
    const missing = new RemoteCredential();
    expect(missing.seal(row, null)).toBeNull();
    expect(missing.binding(row)).not.toHaveProperty('credential');
    expect(() => missing.seal(row, token)).toThrow('unavailable');
    expect(() => new RemoteCredential('bad')).toThrow('unavailable');
    expect(
      () => new RemoteCredential(randomBytes(31).toString('base64')),
    ).toThrow('unavailable');
    row.credential = vault.seal(row, token);
    expect(() => missing.binding(row)).toThrow('unavailable');
    expect(() =>
      new RemoteCredential(randomBytes(32).toString('base64')).binding(row),
    ).toThrow('unavailable');
  });

  it('rejects tampered data, different owners, addresses, services and earlier credentials', () => {
    const row = target();
    row.credential = vault.seal(row, token);
    for (const patch of [
      { userId: 2 },
      { id: randomUUID() },
      { endpoint: row.endpoint + '/other' },
      { serviceId: randomUUID() },
      { credentialRevision: 3 },
    ]) {
      expect(() => vault.binding({ ...row, ...patch })).toThrow('unavailable');
    }
    const data = row.credential!;
    for (const index of [0, 12, 28, data.length - 1]) {
      const credential = Uint8Array.from(data);
      credential[index] ^= 1;
      expect(() => vault.binding({ ...row, credential })).toThrow(
        'unavailable',
      );
    }
    for (const patch of [
      { enabled: false },
      { deletedAt: new Date() },
      { deviceId: randomUUID() },
    ])
      expect(() => vault.binding({ ...row, ...patch })).toThrow('denied');
  });
});
