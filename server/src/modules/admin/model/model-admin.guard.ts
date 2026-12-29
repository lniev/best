import { ErrorCode, modelUserSchema } from '@best/contracts';
import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { type ModelRequest, modelUserId } from './model-http.js';

export const ModelAccessOnly = Reflector.createDecorator<boolean>();
export type AdminModelRequest = ModelRequest & { canManageModels: boolean };

function adminIds() {
  const ids = new Set<number>();
  for (const part of (process.env.MODEL_ADMIN_USER_IDS ?? '').split(',')) {
    const value = part.trim();
    const id = modelUserSchema.shape.id.safeParse(Number(value));
    // Never silently grant a subset of a malformed configuration.
    if (!id.success || String(id.data) !== value) return new Set<number>();
    ids.add(id.data);
  }
  return ids;
}

@Injectable()
export class ModelAdminGuard implements CanActivate {
  private readonly admins = adminIds();

  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AdminModelRequest>();
    const id = modelUserId(request);
    const account = await this.prisma.user.findUnique({
      where: { id },
      select: { isActive: true },
    });
    if (!account?.isActive)
      throw new BusinessException(ErrorCode.TOKEN_INVALID);

    request.canManageModels = this.admins.has(id);
    if (
      !request.canManageModels &&
      !this.reflector.get(ModelAccessOnly, context.getHandler())
    ) {
      throw new BusinessException(ErrorCode.FORBIDDEN);
    }
    return true;
  }
}
