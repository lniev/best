import {
  type CreatePlugin,
  createPluginSchema,
  type InstallPluginPackage,
  installPluginPackageSchema,
  type InstallPluginPackageV2,
  installPluginPackageV2Schema,
  pluginCatalogSnapshotSchema,
  pluginCatalogSnapshotV2Schema,
  pluginResourcesSchema,
  type ReadPluginResources,
  readPluginResourcesSchema,
  type PluginOperationParams,
  pluginOperationParamsSchema,
  type PluginParams,
  pluginParamsSchema,
  pluginListSchema,
  pluginReceiptSchema,
  pluginTargetSchema,
  pluginTaskLeaseSchema,
  type RenewPluginTaskLease,
  renewPluginTaskLeaseSchema,
  type RemovePlugin,
  removePluginSchema,
  type ReplacePlugin,
  replacePluginSchema,
  type ReplacePluginPins,
  replacePluginPinsSchema,
  type ResolvePlugin,
  resolvePluginSchema,
  type SetPluginEnabled,
  setPluginEnabledSchema,
  type UpgradePluginPackage,
  upgradePluginPackageSchema,
  type UpgradePluginPackageV2,
  upgradePluginPackageV2Schema,
} from '@best/contracts';
import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { PluginAppChannel } from './plugin-app-channel.js';
import { PluginAppGateway } from './plugin-app-gateway.js';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard.js';
import {
  CurrentPluginSession,
  PluginGuard,
  PluginOperation,
  PluginResponses,
  PluginUnavailableResponse,
  PluginUpgradeResponses,
  PluginUploadResponses,
  type PluginSession,
} from './plugin-http.js';
import { PluginService } from './plugin.service.js';

@ApiTags('agent')
@PluginResponses()
@UseGuards(JwtAuthGuard, PluginGuard)
@Controller('agent/plugins')
export class PluginController {
  constructor(
    @Inject(PluginService) private readonly service: PluginService,
    @Inject(PluginAppGateway) private readonly gateway: PluginAppGateway,
    @Inject(PluginAppChannel) private readonly channels: PluginAppChannel,
  ) {}

  @Get()
  @PluginOperation(
    'listPlugins',
    '列出本人的网址应用和网址固定顺序',
    pluginListSchema,
  )
  listPlugins(@CurrentPluginSession() session: PluginSession) {
    return this.service.list(session);
  }

  @Post()
  @PluginOperation(
    'createPlugin',
    '登记本人的应用，默认停用',
    pluginReceiptSchema,
  )
  createPlugin(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: createPluginSchema }) body: CreatePlugin,
  ) {
    return this.service.create(session, body);
  }

  // Express resolves matching PUT routes in declaration order.
  @Put('pins')
  @PluginOperation(
    'replacePluginPins',
    '替换网址固定顺序，已固定静态插件时拒绝',
    pluginReceiptSchema,
  )
  replacePluginPins(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: replacePluginPinsSchema }) body: ReplacePluginPins,
  ) {
    return this.service.replacePins(session, body);
  }

  @Get('catalog')
  @PluginUnavailableResponse()
  @PluginOperation(
    'listPluginCatalog',
    '列出本人的网址应用、静态插件和固定顺序',
    pluginCatalogSnapshotSchema,
  )
  listPluginCatalog(@CurrentPluginSession() session: PluginSession) {
    return this.service.listPluginCatalog(session);
  }

  @Get('v2/catalog')
  @PluginUnavailableResponse()
  @PluginOperation(
    'listPluginCatalogV2',
    '列出本人的插件目录、修订声明和固定顺序',
    pluginCatalogSnapshotV2Schema,
  )
  listPluginCatalogV2(@CurrentPluginSession() session: PluginSession) {
    return this.service.listPluginCatalogV2(session);
  }

  @Put('catalog/pins')
  @PluginUnavailableResponse()
  @PluginOperation(
    'replacePluginCatalogPins',
    '替换本人完整插件目录的固定顺序',
    pluginReceiptSchema,
  )
  replacePluginCatalogPins(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: replacePluginPinsSchema }) body: ReplacePluginPins,
  ) {
    return this.service.replacePluginCatalogPins(session, body);
  }

  @Post('packages')
  @PluginUploadResponses()
  @PluginOperation(
    'installPluginPackage',
    '安装本人确认的静态插件包，默认停用',
    pluginReceiptSchema,
  )
  installPluginPackage(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: installPluginPackageSchema }) body: InstallPluginPackage,
  ) {
    return this.service.installPluginPackage(session, body);
  }

  @Post(':installationId/upgrade')
  @PluginUpgradeResponses()
  @PluginOperation(
    'upgradePluginPackage',
    '升级本人指定修订的静态插件',
    pluginReceiptSchema,
  )
  upgradePluginPackage(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: upgradePluginPackageSchema }) body: UpgradePluginPackage,
  ) {
    return this.service.upgradePluginPackage(
      session,
      params.installationId,
      body,
    );
  }

  @Post('v2/packages')
  @PluginUploadResponses()
  @PluginOperation(
    'installPluginPackageV2',
    '安装本人确认只读工具声明的静态插件包，默认停用',
    pluginReceiptSchema,
  )
  installPluginPackageV2(
    @CurrentPluginSession() session: PluginSession,
    @Body({ schema: installPluginPackageV2Schema })
    body: InstallPluginPackageV2,
  ) {
    return this.service.installPluginPackageV2(session, body);
  }

  @Post('v2/:installationId/upgrade')
  @PluginUpgradeResponses()
  @PluginOperation(
    'upgradePluginPackageV2',
    '升级指定插件修订并确认只读工具声明的登记或移除',
    pluginReceiptSchema,
  )
  upgradePluginPackageV2(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: upgradePluginPackageV2Schema })
    body: UpgradePluginPackageV2,
  ) {
    return this.service.upgradePluginPackageV2(
      session,
      params.installationId,
      body,
    );
  }

  @Post(':installationId/task-lease')
  @PluginUnavailableResponse()
  @PluginOperation(
    'renewPluginTaskLease',
    '续期本人同步插件当前修订的任务占用',
    pluginTaskLeaseSchema,
  )
  renewPluginTaskLease(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: renewPluginTaskLeaseSchema }) body: RenewPluginTaskLease,
  ) {
    return this.service.renewPluginTaskLease(
      session,
      params.installationId,
      body,
    );
  }

  @Post(':installationId/resources')
  @PluginUnavailableResponse()
  @PluginOperation(
    'readPluginResources',
    '核验入口并读取本人已启用的指定修订资源',
    pluginResourcesSchema,
  )
  readPluginResources(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: readPluginResourcesSchema }) body: ReadPluginResources,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    if (
      request.headers['x-best-app-step'] !== undefined ||
      request.headers['x-best-app-request'] !== undefined
    )
      return this.gateway.resources(
        this.channels,
        request,
        response,
        session,
        params.installationId,
        body,
      );
    return this.service.readPluginResources(
      session,
      params.installationId,
      body,
    );
  }

  @Put(':installationId')
  @PluginOperation(
    'replacePlugin',
    '编辑应用，改绑时停用并取消固定',
    pluginReceiptSchema,
  )
  replacePlugin(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: replacePluginSchema }) body: ReplacePlugin,
  ) {
    return this.service.replace(session, params.installationId, body);
  }

  @Patch(':installationId/enabled')
  @PluginUnavailableResponse()
  @PluginOperation(
    'setPluginEnabled',
    '启停应用，保留原固定位置',
    pluginReceiptSchema,
  )
  setPluginEnabled(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: setPluginEnabledSchema }) body: SetPluginEnabled,
  ) {
    return this.service.setEnabled(session, params.installationId, body);
  }

  @Post(':installationId/remove')
  @PluginUnavailableResponse()
  @PluginOperation('removePlugin', '移除本人的应用登记', pluginReceiptSchema)
  removePlugin(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: removePluginSchema }) body: RemovePlugin,
  ) {
    return this.service.remove(session, params.installationId, body);
  }

  @Post(':installationId/resolve')
  @PluginOperation(
    'resolvePlugin',
    '核验本人本次打开的精确目标',
    pluginTargetSchema,
  )
  resolvePlugin(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginParamsSchema }) params: PluginParams,
    @Body({ schema: resolvePluginSchema }) body: ResolvePlugin,
  ) {
    return this.service.resolve(session, params.installationId, body);
  }

  @Get('operations/:operationId')
  @PluginOperation(
    'getPluginOperation',
    '查询本人的成功回执',
    pluginReceiptSchema,
  )
  getPluginOperation(
    @CurrentPluginSession() session: PluginSession,
    @Param({ schema: pluginOperationParamsSchema })
    params: PluginOperationParams,
  ) {
    return this.service.receipt(session, params.operationId);
  }
}
