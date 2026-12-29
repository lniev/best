import {
  Body,
  Controller,
  Get,
  Put,
  Post,
  Req,
  UseGuards,
  Inject,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  ModelOperation,
  ModelResponses,
  type ModelRequest,
} from '../../admin/model/model-http.js';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import { ErrorCode } from '@best/contracts';
import { AuthSessionLifecycle } from '../../auth/auth-session-lifecycle.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  cloudSpaceStateSchema,
  cloudCatalogWriteSchema,
  cloudPageWriteSchema,
  cloudPageRefSchema,
  cloudFileRefSchema,
  cloudCatalogRevisionSchema,
  type CloudSpaceState,
  type CloudCatalogWrite,
  type CloudPageWrite,
  type CloudPageRef,
  type CloudFileRef,
  type CloudCatalogRevision,
  cloudAttachmentSchema,
  type CloudAttachment,
} from '@best/contracts';
import { CloudSpaceService } from './cloud-space.service.js';

@ApiTags('agent')
@ModelResponses()
@UseGuards(JwtAuthGuard)
@Controller('agent/resource-space')
export class CloudSpaceController {
  constructor(
    @Inject(CloudSpaceService) private readonly cloudSpace: CloudSpaceService,
    @Inject(AuthSessionLifecycle)
    private readonly sessions: AuthSessionLifecycle,
  ) {}

  private async owner(request: ModelRequest): Promise<number> {
    const login = await this.sessions.current(request);
    if (!login) {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    return login.userId;
  }

  @Get()
  @ModelOperation(
    'getCloudSpace',
    '获取云端资源空间状态',
    cloudSpaceStateSchema,
  )
  async getCloudSpace(@Req() request: ModelRequest): Promise<CloudSpaceState> {
    const userId = await this.owner(request);
    return this.cloudSpace.get(userId);
  }

  @Put('catalog')
  @ModelOperation(
    'saveCloudCatalog',
    '保存云端资源目录',
    cloudCatalogRevisionSchema,
    'body',
  )
  async saveCloudCatalog(
    @Body({ schema: cloudCatalogWriteSchema }) input: CloudCatalogWrite,
    @Req() request: ModelRequest,
  ): Promise<CloudCatalogRevision> {
    const userId = await this.owner(request);
    return this.cloudSpace.catalog(userId, input);
  }

  @Post('pages')
  @ModelOperation(
    'saveCloudPage',
    '保存云端资源页面',
    cloudPageRefSchema,
    'body',
  )
  async saveCloudPage(
    @Body({ schema: cloudPageWriteSchema }) input: CloudPageWrite,
    @Req() request: ModelRequest,
  ): Promise<CloudPageRef> {
    const userId = await this.owner(request);
    return this.cloudSpace.savePage(userId, input);
  }

  @Post('uploads')
  @ModelOperation(
    'uploadCloudResource',
    '上传云端资源附件',
    cloudFileRefSchema,
    'body',
  )
  async uploadCloudResource(
    @Body({ schema: cloudAttachmentSchema }) input: CloudAttachment,
    @Req() request: ModelRequest,
  ): Promise<CloudFileRef> {
    const userId = await this.owner(request);
    return this.cloudSpace.upload(userId, input);
  }
}
