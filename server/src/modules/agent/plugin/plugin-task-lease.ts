import {
  ErrorCode,
  PLUGIN_SQUARES_TARGET,
  PLUGIN_TASK_LEASE_MS,
  pluginParamsSchema,
  renewPluginTaskLeaseSchema,
  type PluginTaskLease,
  type RenewPluginTaskLease,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type { PluginSession } from './plugin-http.js';
import { currentPackage } from './plugin-package.js';
import {
  conflict,
  lockCatalog,
  verifyCommit,
  type Tx,
} from './plugin-repository.js';

// Both publication checkpoints hold the same owner lock as renewal.
// Sample the database clock after waiting, not at transaction start.
export async function assertPluginUpgradeAvailable(
  tx: Tx,
  userId: number,
  installationId: string,
) {
  const [row] = await tx.$queryRaw<{ busy: boolean }[]>`
    SELECT COALESCE(task_busy_until > clock_timestamp(), false) AS busy
    FROM personal_plugins
    WHERE user_id = ${userId} AND id = ${installationId}::uuid
  `;
  if (!row) conflict();
  if (row.busy) throw new BusinessException(ErrorCode.PLUGIN_TASK_BUSY);
}

export async function renewPluginTaskLease(
  db: PrismaService,
  session: PluginSession,
  installationId: string,
  body: RenewPluginTaskLease,
): Promise<PluginTaskLease> {
  const input = renewPluginTaskLeaseSchema.safeParse(body);
  if (
    !input.success ||
    !pluginParamsSchema.safeParse({ installationId }).success
  )
    throw new BusinessException(ErrorCode.INVALID_PARAMS);
  const { expectedVersion, revisionId } = input.data;
  const { userId } = session;
  await session.assertCurrent();
  await db.$transaction(async (tx) => {
    await lockCatalog(tx, userId);
    session.assertLive();
    const { item } = await currentPackage(
      tx,
      userId,
      installationId,
      expectedVersion,
    );
    if (item.revisionId !== revisionId) conflict();
    if (
      !item.enabled ||
      !item.sdk ||
      !item.requestedPermissions.some(
        (p) =>
          p.action === 'services.call' && p.target === PLUGIN_SQUARES_TARGET,
      )
    )
      throw new BusinessException(ErrorCode.FORBIDDEN);

    // A single deadline covers all hosts. No individual host may release it.
    const count = await tx.$executeRaw`
      UPDATE personal_plugins
      SET task_busy_until = GREATEST(task_busy_until,
        clock_timestamp() + ${PLUGIN_TASK_LEASE_MS} * interval '1 millisecond')
      WHERE user_id = ${userId} AND id = ${installationId}::uuid
        AND version = ${expectedVersion} AND revision_id = ${revisionId}::uuid
        AND source = 'directory' AND enabled AND NOT removing
    `;
    if (count !== 1) conflict();
    await verifyCommit(tx, session);
  });
  await session.assertCurrent();
  return {
    userId,
    installationId,
    version: expectedVersion,
    revisionId,
    leaseMs: PLUGIN_TASK_LEASE_MS,
  };
}
