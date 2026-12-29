import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  PLUGIN_UPLOAD_JSON_BYTES,
  hasPluginPackageView,
  inspectPluginPackageWrite,
  pluginPackageReadbackSummary,
  pluginRevisionSummarySchema,
  pluginResourcesSchema,
  staticPluginInstallationV2Schema,
  validatePluginPackage,
  type PluginPackagePreview,
  type PluginRevisionSummary,
  type PluginTransferFile,
  type ReadPluginResources,
} from '@best/contracts';
import { ServiceUnavailableException } from '@nestjs/common';
import { z } from 'zod';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type {
  PersonalPlugin,
  PluginPackageRevision,
} from '../../../generated/prisma/client.js';
import type { PluginSession } from './plugin-http.js';
import { checkVersion, conflict, type Tx } from './plugin-repository.js';
import type { PluginPackageStorage } from './storage/plugin-package.storage.js';

export type Upload = Awaited<
  ReturnType<typeof inspectPluginPackageWrite>
>['body'];
const stored = z.strictObject({
  schemaVersion: z.literal(1),
  files: pluginResourcesSchema.shape.files,
});

export function scopeOf({ userId, installationId, id }: PluginPackageRevision) {
  return { userId, installationId, revisionId: id };
}

function sha256(data: Uint8Array) {
  return createHash('sha256').update(data).digest('hex');
}

async function inspect(files: PluginTransferFile[], digest: string) {
  const preview = await validatePluginPackage(
    files.map(({ path, base64 }) => ({
      path,
      kind: 'file',
      bytes: Buffer.from(base64, 'base64'),
    })),
    digest,
  );
  if (!preview.installable) throw new Error('Unavailable entry');
  return preview;
}

function metadata(p: PluginPackagePreview, summary: PluginRevisionSummary) {
  return {
    pluginId: p.manifest.id,
    packageVersion: p.manifest.packageVersion,
    packageDigest: p.digest,
    summary,
  };
}

function serialize(p: PluginPackagePreview) {
  const files = p.files.map(({ path, bytes }) => ({
    path,
    base64: Buffer.from(bytes).toString('base64'),
  }));
  return Buffer.from(JSON.stringify({ schemaVersion: 1, files }));
}

export async function prepareUpload(id: string | null, input: Upload) {
  try {
    const { body, preview, summary } = await inspectPluginPackageWrite(
      id,
      input,
    );
    const bytes = serialize(preview);
    return {
      body,
      bytes,
      record: {
        ...metadata(preview, summary),
        bytes: bytes.length,
        sha256: sha256(bytes),
      },
    };
  } catch {
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  }
}

export function packageItem(
  item: PersonalPlugin & { revision: PluginPackageRevision | null },
) {
  const revision = item.revision;
  if (
    !revision ||
    item.source !== 'directory' ||
    item.url !== null ||
    item.revisionId !== revision.id ||
    item.pluginId !== revision.pluginId ||
    revision.source !== item.source ||
    revision.userId !== item.userId ||
    revision.installationId !== item.id ||
    (!item.removing && revision.state !== 'live')
  )
    throw new ServiceUnavailableException();
  const summary = pluginRevisionSummarySchema.safeParse(revision.summary);
  if (!summary.success || summary.data.name !== item.name)
    throw new ServiceUnavailableException();
  return staticPluginInstallationV2Schema.parse({
    ...summary.data,
    source: item.source,
    installationId: item.id,
    version: item.version,
    icon: item.icon,
    enabled: item.enabled,
    removing: item.removing,
    revisionId: revision.id,
    pluginId: revision.pluginId,
    packageVersion: revision.packageVersion,
    packageDigest: revision.packageDigest,
  });
}

// Never use an object locator supplied by a client. The owned installation
// points to a single revision, checked again after any network round trip.
export async function currentPackage(
  db: Tx,
  userId: number,
  id: string,
  version: number,
) {
  const row = await db.personalPlugin.findUnique({
    where: { userId_id: { userId, id } },
    include: { revision: true },
  });
  if (!row || row.url !== null)
    throw new BusinessException(ErrorCode.NOT_FOUND);
  checkVersion(row.version, version);
  if (row.removing) throw new BusinessException(ErrorCode.FORBIDDEN);
  const item = packageItem(row);
  return { item, revision: row.revision! };
}

export async function readVerified(
  storage: PluginPackageStorage,
  session: PluginSession,
  revision: PluginPackageRevision,
  original?: Buffer,
) {
  const { objectVersion, bytes, sha256: hash } = revision;
  const signal = AbortSignal.any([session.signal, AbortSignal.timeout(5000)]);
  session.assertLive();
  try {
    const data = await storage.read(
      scopeOf(revision),
      { objectVersion, bytes, sha256: hash },
      signal,
    );
    signal.throwIfAborted();
    if (
      data.length !== bytes ||
      bytes > PLUGIN_UPLOAD_JSON_BYTES ||
      sha256(data) !== hash ||
      (original && !original.equals(data))
    )
      throw new Error('Invalid object');
    const { files } = stored.parse(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)),
    );
    const preview = await inspect(files, revision.packageDigest);
    // Identical package bytes can belong to different confirmation protocols.
    // Only the immutable stored summary selects the read-back branch.
    const meta = metadata(
      preview,
      pluginPackageReadbackSummary(preview, revision.summary),
    );
    if (
      !serialize(preview).equals(data) ||
      meta.pluginId !== revision.pluginId ||
      meta.packageVersion !== revision.packageVersion ||
      !isDeepStrictEqual(meta.summary, revision.summary)
    )
      throw new Error('Invalid revision');
    signal.throwIfAborted();
    return files;
  } catch {
    session.assertLive();
    throw new ServiceUnavailableException();
  }
}

export async function authorizeRead(
  db: Tx,
  session: PluginSession,
  id: string,
  request: ReadPluginResources,
) {
  const { item, revision } = await currentPackage(
    db,
    session.userId,
    id,
    request.expectedVersion,
  );
  if (item.revisionId !== request.revisionId) conflict();
  if (!item.enabled || !hasPluginPackageView(item, request.viewId))
    throw new BusinessException(ErrorCode.FORBIDDEN);
  return revision;
}
