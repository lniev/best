import {
  type DeleteMcpConnectionQuery,
  deleteMcpConnectionQuerySchema,
  mcpConnectionListSchema,
  type McpConnectionParams,
  mcpConnectionParamsSchema,
  mcpConnectionSchema,
  type McpCredentialReplace,
  mcpCredentialReplaceSchema,
  mcpDiscoverySchema,
  type McpEnabledChange,
  mcpEnabledChangeSchema,
  type McpRemoteCreate,
  mcpRemoteCreateSchema,
  type McpRemoteReplace,
  mcpRemoteReplaceSchema,
  type McpRevision,
  mcpRevisionSchema,
  type McpToolChange,
  mcpToolChangeSchema,
  mcpToolListSchema,
} from '@best/contracts';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../../auth/jwt-auth.guard.js';
import {
  CurrentMcpSession,
  McpManagementGuard,
  McpOperation,
  McpResponses,
  type McpSession,
} from './mcp-management-http.js';
import { McpManagementService } from './mcp-management.service.js';

@ApiTags('agent')
@McpResponses()
@UseGuards(JwtAuthGuard, McpManagementGuard)
@Controller('agent/mcp/connections')
export class McpManagementController {
  constructor(
    @Inject(McpManagementService)
    private readonly service: McpManagementService,
  ) {}

  @Get()
  @McpOperation(
    'listMcpConnections',
    '列出本人的远程 MCP 连接',
    mcpConnectionListSchema,
  )
  list(@CurrentMcpSession() session: McpSession) {
    return this.service.list(session);
  }

  @Post()
  @McpOperation(
    'createMcpConnection',
    '保存本人远程连接，不发起网络请求',
    mcpConnectionSchema,
  )
  create(
    @CurrentMcpSession() session: McpSession,
    @Body({ schema: mcpRemoteCreateSchema }) body: McpRemoteCreate,
  ) {
    return this.service.create(session, body);
  }

  @Put(':connectionId')
  @McpOperation(
    'replaceMcpConnection',
    '全量替换远程服务，省略凭据即清除',
    mcpConnectionSchema,
  )
  replace(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Body({ schema: mcpRemoteReplaceSchema }) body: McpRemoteReplace,
  ) {
    return this.service.replace(session, params.connectionId, body);
  }

  @Patch(':connectionId/enabled')
  @McpOperation(
    'setMcpConnectionEnabled',
    '启停连接并作废旧的工具授权',
    mcpConnectionSchema,
  )
  enable(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Body({ schema: mcpEnabledChangeSchema }) body: McpEnabledChange,
  ) {
    return this.service.enable(session, params.connectionId, body);
  }

  @Put(':connectionId/credential')
  @McpOperation(
    'replaceMcpCredential',
    '替换专属凭据，传 null 清除',
    mcpConnectionSchema,
  )
  credential(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Body({ schema: mcpCredentialReplaceSchema }) body: McpCredentialReplace,
  ) {
    return this.service.credential(session, params.connectionId, body);
  }

  @Delete(':connectionId')
  @McpOperation('deleteMcpConnection', '删除本人连接及凭据', z.null())
  remove(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Query({ schema: deleteMcpConnectionQuerySchema })
    query: DeleteMcpConnectionQuery,
  ) {
    return this.service.remove(session, { ...params, ...query });
  }

  @Post(':connectionId/discover')
  @McpOperation(
    'discoverMcpTools',
    '测试连接并重新发现工具，不执行工具',
    mcpDiscoverySchema,
  )
  discover(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Body({ schema: mcpRevisionSchema }) body: McpRevision,
  ) {
    return this.service.discover(session, { ...params, ...body });
  }

  @Get(':connectionId/tools')
  @McpOperation(
    'listMcpTools',
    '读取本人连接下的工具列表及可用状态',
    mcpToolListSchema,
  )
  tools(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
  ) {
    return this.service.tools(session, params.connectionId);
  }

  @Patch(':connectionId/tools')
  @McpOperation(
    'setMcpToolEnabled',
    '按工具标识单独启停只读工具',
    mcpConnectionSchema,
  )
  enableTool(
    @CurrentMcpSession() session: McpSession,
    @Param({ schema: mcpConnectionParamsSchema }) params: McpConnectionParams,
    @Body({ schema: mcpToolChangeSchema }) body: McpToolChange,
  ) {
    return this.service.enableTool(session, params.connectionId, body);
  }
}
