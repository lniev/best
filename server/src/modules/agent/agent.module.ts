import { Module } from '@nestjs/common';
import { AutomationController } from './automation/automation.controller.js';
import { AutomationEngine } from './automation/engine.service.js';
import { AutomationService } from './automation/automation.service.js';
import { AutomationQueue } from './automation/queue.service.js';
import { AutomationScheduler } from './automation/scheduler.service.js';
import { DatabaseModule } from '../../database/database.module.js';
import { PrismaService } from '../../database/prisma.service.js';
import { ModelModule } from '../admin/model/model.module.js';
import { AuthSessionLifecycle } from '../auth/auth-session-lifecycle.js';
import { AuthModule } from '../auth/auth.module.js';
import { AvailableModelController } from './available-model.controller.js';
import { ChatService } from './chat/chat.service.js';
import { CloudJobStore } from './chat/cloud-job-store.js';
import { CloudRecoveryService } from './chat/cloud-recovery.service.js';
import { CheckpointService } from './checkpoint/checkpoint.service.js';
import { CloudComputerBroker } from './computer-use/broker.js';
import { ComputerController } from './computer-use/computer.controller.js';
import { ConversationController } from './conversation/conversation.controller.js';
import { ConversationService } from './conversation/conversation.service.js';
import { ZevService } from './decision/zev.service.js';
import { ExecutionImageController } from './execution-images/execution-image.controller.js';
import { ExecutionImageService } from './execution-images/execution-image.service.js';
import { CloudFileController } from './files/cloud-file.controller.js';
import { CloudFileService } from './files/cloud-file.service.js';
import { CloudSpaceService } from './files/cloud-space.service.js';
import { CloudSpaceController } from './files/cloud-space.controller.js';
import {
  McpApprovalController,
  McpApprovalService,
} from './mcp/approval/index.js';
import { McpApprovalV2Controller } from './mcp/approval/mcp-approval-v2.controller.js';
import { PluginApprovalService } from './mcp/approval/plugin-approval.service.js';
import {
  McpCatalogService,
  MCP_READ_INVALIDATION,
} from './mcp/catalog/mcp-catalog.service.js';
import { DeviceHost } from './mcp/device-host/index.js';
import { DeviceSessionController } from './mcp/device-session.controller.js';
import { MCP_MANAGEMENT_LIFECYCLE } from './mcp/management/mcp-management-http.js';
import { McpManagementController } from './mcp/management/mcp-management.controller.js';
import { McpManagementService } from './mcp/management/mcp-management.service.js';
import { McpHttpService } from './mcp/mcp-http.service.js';
import { RemoteAppReadTransport } from './mcp/remote/app-read-transport.js';
import {
  PLUGIN_APP_INGRESS,
  PluginAppChannel,
} from './plugin/plugin-app-channel.js';
import { PluginAppControlController } from './plugin/plugin-app-control.controller.js';
import { PluginAppGateway } from './plugin/plugin-app-gateway.js';
import { PluginAppReadController } from './plugin/plugin-app-read.controller.js';
import { PluginAppReadService } from './plugin/plugin-app-read.service.js';
import { LocalPluginToolsController } from './plugin/local-plugin-tools.controller.js';
import { LocalPluginToolsService } from './plugin/local-plugin-tools.service.js';
import { PluginController } from './plugin/plugin.controller.js';
import { PluginReadBindingController } from './plugin/plugin-read-binding.controller.js';
import { PluginReadBindingService } from './plugin/plugin-read-binding.service.js';
import { PluginReadRegistry } from './plugin/plugin-read-registry.js';
import {
  PLUGIN_READ_INVALIDATED,
  PluginService,
} from './plugin/plugin.service.js';
import { PluginPackageStorage } from './plugin/storage/plugin-package.storage.js';
import { AGENT_TOOLS, DeepAgentService } from './runtime/deep-agent.service.js';
import { SkillController } from './skill/skill.controller.js';
import { SkillService } from './skill/skill.service.js';
import { S3SkillStorageProvider } from './skill/storage/s3-skill-storage.provider.js';
import { SkillStorageProvider } from './skill/storage/skill-storage.provider.js';
import { PromptSuggestionService } from './prompt-suggestion/prompt-suggestion.service.js';
import { PromptSuggestionController } from './prompt-suggestion/prompt-suggestion.controller.js';
import { TemporaryChatController } from './temporary/temporary-chat.controller.js';
import { TemporaryChatService } from './temporary/temporary-chat.service.js';
import { McpRunService } from './tool/mcp-run.js';
import { ReadToolRegistry } from './tool/read-gateway.js';

@Module({
  imports: [AuthModule, DatabaseModule, ModelModule],
  controllers: [
    AutomationController,
    ConversationController,
    AvailableModelController,
    SkillController,
    PluginController,
    PluginReadBindingController,
    PluginAppControlController,
    PluginAppReadController,
    McpManagementController,
    McpApprovalController,
    McpApprovalV2Controller,
    DeviceSessionController,
    LocalPluginToolsController,
    CloudFileController,
    CloudSpaceController,
    ExecutionImageController,
    ComputerController,
    TemporaryChatController,
    PromptSuggestionController,
  ],
  providers: [
    AutomationService,
    AutomationEngine,
    AutomationQueue,
    AutomationScheduler,
    LocalPluginToolsService,
    CloudFileService,
    CloudSpaceService,
    ExecutionImageService,
    CloudComputerBroker,
    TemporaryChatService,
    PromptSuggestionService,
    ConversationService,
    ChatService,
    CloudJobStore,
    CloudRecoveryService,
    McpCatalogService,
    McpManagementService,
    McpApprovalService,
    PluginApprovalService,
    McpHttpService,
    McpRunService,
    { provide: MCP_MANAGEMENT_LIFECYCLE, useExisting: McpApprovalService },
    {
      provide: DeviceHost,
      inject: [PrismaService, McpCatalogService, AuthSessionLifecycle],
      useFactory: (
        db: PrismaService,
        catalog: McpCatalogService,
        sessions: AuthSessionLifecycle,
      ) => new DeviceHost(db, catalog, sessions),
    },
    CheckpointService,
    DeepAgentService,
    SkillService,
    PluginReadRegistry,
    {
      provide: PLUGIN_READ_INVALIDATED,
      inject: [PluginReadRegistry],
      useFactory: (registry: PluginReadRegistry) => registry.invalidate,
    },
    { provide: MCP_READ_INVALIDATION, useExisting: PLUGIN_READ_INVALIDATED },
    PluginService,
    PluginReadBindingService,
    PluginAppGateway,
    { provide: PLUGIN_APP_INGRESS, useExisting: PluginAppGateway },
    PluginAppChannel,
    {
      provide: PluginAppReadService,
      inject: [
        PrismaService,
        PluginPackageStorage,
        PluginReadBindingService,
        PluginReadRegistry,
        AuthSessionLifecycle,
        McpCatalogService,
        PluginAppChannel,
      ],
      useFactory: (
        db: PrismaService,
        storage: PluginPackageStorage,
        bindings: PluginReadBindingService,
        registry: PluginReadRegistry,
        sessions: AuthSessionLifecycle,
        catalog: McpCatalogService,
        hosts: PluginAppChannel,
      ) =>
        new PluginAppReadService({
          db,
          storage,
          bindings,
          registry,
          sessions,
          catalog,
          hosts,
          transport: new RemoteAppReadTransport(catalog, sessions),
        }),
    },
    PluginPackageStorage,
    ZevService,
    ReadToolRegistry,
    { provide: SkillStorageProvider, useClass: S3SkillStorageProvider },
    { provide: AGENT_TOOLS, useValue: [] },
  ],
  exports: [SkillService, ZevService],
})
export class AgentModule {}
