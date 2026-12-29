import { createHash, timingSafeEqual } from 'node:crypto';
import { ErrorCode, type LocalPluginRequest } from '@best/contracts';
import { BusinessException } from '../../common/exceptions/business.exception.js';
import type { Prisma } from '../../generated/prisma/client.js';

// Provision on the first authenticated start. A new login can bind another
// device, but cannot replace the secret or reactivate a revoked device.
export async function lockLocalDevice(
  tx: Prisma.TransactionClient,
  userId: number,
  input: Pick<LocalPluginRequest, 'deviceId' | 'deviceSecret'> & {
    op: 'start' | 'check';
  },
) {
  const { deviceId: id, deviceSecret } = input;
  const digest = createHash('sha256').update(deviceSecret).digest();
  if (input.op === 'start') {
    await tx.localDevice.createMany({
      data: [{ userId, id, secretHash: digest.toString('hex') }],
      skipDuplicates: true,
    });
  }
  // Serialize only short lease transitions, never model or tool requests.
  const [row] = await tx.$queryRaw<{ hash: string }[]>`
    SELECT secret_hash AS hash FROM local_devices
    WHERE user_id = ${userId} AND id = ${id}::uuid AND revoked_at IS NULL
    FOR UPDATE
  `;
  if (!row || !timingSafeEqual(digest, Buffer.from(row.hash, 'hex')))
    throw new BusinessException(ErrorCode.FORBIDDEN);
}
