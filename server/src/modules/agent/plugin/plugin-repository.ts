import { createHash } from 'node:crypto';
import {
  ErrorCode,
  parsePluginBinding,
  type CreatePlugin,
  type PluginInput,
  type PluginReceipt,
  type RemovePlugin,
  type ReplacePlugin,
  type ReplacePluginPins,
  type SetPluginEnabled,
} from '@best/contracts';
import { Logger } from '@nestjs/common';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import {
  Prisma,
  type PluginCatalog,
} from '../../../generated/prisma/client.js';
import type { PluginSession } from './plugin-http.js';
import type { Upload } from './plugin-package.js';
import type { ReadInvalidation } from './plugin-read-source.js';

export type Tx = Prisma.TransactionClient;
export type NotifyReadInvalidations = (
  changes: readonly ReadInvalidation[],
) => void;
type Mutation =
  | CreatePlugin
  | ReplacePlugin
  | ReplacePluginPins
  | RemovePlugin
  | SetPluginEnabled
  | Upload;
type Change = {
  installationId: string | null;
  changed: boolean;
  pinsChanged?: boolean;
  invalidations?: readonly ReadInvalidation[];
};

export function conflict(): never {
  throw new BusinessException(ErrorCode.CONFLICT);
}

export function checkVersion(actual: number, expected: number) {
  if (actual !== expected) conflict();
}

export function nextVersion(version: number) {
  if (version >= 2_147_483_647) conflict();
  return version + 1;
}

export function bindingOf(url: string) {
  const binding = parsePluginBinding(url);
  if (!binding) throw new BusinessException(ErrorCode.INVALID_PARAMS);
  return binding;
}

export function fields({ url, name, icon }: PluginInput) {
  return { url: bindingOf(url).url, name, icon: icon ?? null };
}

export function operationDigest(
  operation: string,
  id: string | null,
  input: Mutation,
) {
  const { operationId: _key, ...body } = input;
  // Replace files with their validated digest but keep readSupport: identical
  // bytes submitted under a different confirmation must not replay a receipt.
  const normalized =
    'url' in body
      ? { ...body, ...fields(body) }
      : 'files' in body
        ? { ...body, files: undefined }
        : body;
  const json = JSON.stringify(
    [operation, id, normalized],
    (_, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).sort(([a], [b]) =>
              a < b ? -1 : a > b ? 1 : 0,
            ),
          )
        : value,
  );
  return createHash('sha256').update(json).digest('hex');
}

export async function installation(
  db: Tx,
  userId: number,
  id: string,
  version: number,
) {
  const item = await db.personalPlugin.findUnique({
    where: { userId_id: { userId, id } },
  });
  if (!item) throw new BusinessException(ErrorCode.NOT_FOUND);
  checkVersion(item.version, version);
  return item;
}

export async function readPins(db: Tx, userId: number) {
  const pins = await db.pluginPin.findMany({
    where: { userId },
    orderBy: { position: 'asc' },
    select: { installationId: true },
  });
  return pins.map((pin) => pin.installationId);
}

export async function writePins(tx: Tx, userId: number, ids: string[]) {
  await tx.pluginPin.deleteMany({ where: { userId } });
  if (ids.length)
    await tx.pluginPin.createMany({
      data: ids.map((installationId, position) => ({
        userId,
        installationId,
        position,
      })),
    });
}

export async function unpin(tx: Tx, userId: number, id: string) {
  const pins = await readPins(tx, userId);
  if (!pins.includes(id)) return false;
  await writePins(
    tx,
    userId,
    pins.filter((pin) => pin !== id),
  );
  return true;
}

export async function findReceipt(db: Tx, userId: number, operationId: string) {
  return db.pluginOperation.findUnique({
    where: { userId_operationId: { userId, operationId } },
    select: { digest: true, installationId: true, catalogVersion: true },
  });
}

// A session can expire while waiting for its own row or the user row.
// Materialize the locked row before testing the database clock.
export async function verifyCommit(tx: Tx, session: PluginSession) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    WITH locked AS MATERIALIZED (
      SELECT s.id, s.expires_at FROM auth_sessions s JOIN users u ON s.user_id = u.id
      WHERE s.id = ${session.sessionId}::uuid AND s.user_id = ${session.userId}
        AND s.revoked_at IS NULL AND u.is_active
      FOR SHARE OF s, u
    )
    SELECT id FROM locked WHERE expires_at > clock_timestamp()
  `;
  if (!rows.length) throw new BusinessException(ErrorCode.TOKEN_INVALID);
  session.assertLive();
}

export async function lockCatalog(tx: Tx, userId: number) {
  await tx.$executeRaw`INSERT INTO plugin_catalogs (user_id) VALUES (${userId})
        ON CONFLICT (user_id) DO NOTHING`;
  const [catalog] = await tx.$queryRaw<PluginCatalog[]>`
        SELECT user_id AS "userId", catalog_version AS "catalogVersion", pins_version AS "pinsVersion"
        FROM plugin_catalogs WHERE user_id = ${userId} FOR UPDATE
      `;

  return catalog;
}

export async function replay(
  db: Tx,
  userId: number,
  operationId: string,
  digest: string,
) {
  const prior = await findReceipt(db, userId, operationId);
  if (!prior) return;
  if (prior.digest !== digest) conflict();
  return {
    userId,
    operationId,
    installationId: prior.installationId,
    catalogVersion: prior.catalogVersion,
  };
}

export async function write(
  db: PrismaService,
  session: PluginSession,
  operation: string,
  id: string | null,
  input: Mutation,
  apply: (tx: Tx, catalog: PluginCatalog) => Promise<Change>,
  notify?: NotifyReadInvalidations,
): Promise<PluginReceipt> {
  const { userId } = session;
  const { operationId } = input;
  const digest = operationDigest(operation, id, input);
  const result = await db
    .$transaction(async (tx) => {
      const catalog = await lockCatalog(tx, userId);
      const prior = await replay(tx, userId, operationId, digest);
      if (prior) return { receipt: prior };
      const { installationId, changed, pinsChanged, invalidations } =
        await apply(tx, catalog);
      const catalogVersion = changed
        ? nextVersion(catalog.catalogVersion)
        : catalog.catalogVersion;
      if (changed)
        await tx.pluginCatalog.update({
          where: { userId },
          data: {
            catalogVersion,
            pinsVersion: pinsChanged
              ? nextVersion(catalog.pinsVersion)
              : catalog.pinsVersion,
          },
        });
      const receipt = { userId, operationId, installationId, catalogVersion };
      await tx.pluginOperation.create({ data: { ...receipt, digest } });
      await verifyCommit(tx, session);
      return { receipt, invalidations };
    })
    .catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      )
        conflict();
      throw error;
    });
  // Revocation is durable even if the initiating session has just ended.
  // Only the committed attempt carries changes. A replay never redelivers.
  if (notify && result.invalidations?.length) {
    const failed = () =>
      Logger.warn(
        'Plugin read invalidation notification failed',
        'PluginRepository',
      );
    try {
      void Promise.resolve(notify(result.invalidations)).catch(failed);
    } catch {
      failed();
    }
  }
  await session.assertCurrent();
  return result.receipt;
}
