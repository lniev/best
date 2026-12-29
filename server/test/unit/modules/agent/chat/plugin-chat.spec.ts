import { randomUUID } from 'node:crypto';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import type { PluginApprovalService } from '../../../../../src/modules/agent/mcp/approval/plugin-approval.service.js';
import { DeepAgentService } from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import type { McpRunService } from '../../../../../src/modules/agent/tool/mcp-run.js';
import { chatFixture } from '../../../../chat.fixture.js';

function setup(enabled = true) {
  const f = chatFixture();
  const controller = new AbortController();
  const login = { userId: 1, sessionId: randomUUID() };
  const context = { login, signal: controller.signal };
  const session = {
    ...login,
    signal: controller.signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
    domains: [],
  };
  const body = {
    ...f.input,
    pluginSelection: {
      installationId: randomUUID(),
      expectedVersion: 1,
      expectedRevisionId: randomUUID(),
      tools: [
        {
          toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
          revision: 3,
          ref: 'days',
          linkId: randomUUID(),
        },
      ],
    },
  };
  const owner = {
    bind: vi.fn(),
    close: vi.fn(),
    take: vi.fn(),
    beforeModel: vi.fn(),
  };
  const open = vi.fn(() => owner);
  const bindMcp = vi.fn();
  const begin = vi.fn().mockResolvedValue({
    ...f.generation,
    protocolVersion: 2,
    bindMcp,
    pluginSelection: body.pluginSelection,
  });
  const service = { ...f.conversations, beginPluginGeneration: begin };
  const agent = new DeepAgentService(f.model, [], f.checkpoints);
  const chat = new ChatService(
    service as unknown as ConversationService,
    f.model,
    agent,
    f.skills,
    f.zev,
    { open: vi.fn() } as unknown as McpRunService,
    enabled ? ({ open } as unknown as PluginApprovalService) : undefined,
  );
  const send = () => chat.sendPlugin(session, f.conversation.id, body, context);
  return {
    ...f,
    session,
    controller,
    context,
    owner,
    open,
    begin,
    bindMcp,
    send,
  };
}

describe('M7 chat ownership', () => {
  it('fails closed with no V2 owner, a replaced login or a cancelled request', async () => {
    const missing = setup(false);
    await expect(missing.send()).rejects.toThrow();
    expect(missing.begin).not.toHaveBeenCalled();
    const f = setup();
    f.context.login.sessionId = randomUUID();
    await expect(f.send()).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
    const cancelled = setup();
    cancelled.controller.abort();
    await expect(cancelled.send()).rejects.toThrow();
    expect(cancelled.open).not.toHaveBeenCalled();
  });
  it('closes the owner without binding a redacted duplicate or reopening a generation', async () => {
    const f = setup();
    const message = { ...f.generation.message, content: '', redacted: true };
    f.begin.mockResolvedValue({ kind: 'duplicate', message });
    expect(await f.send()).toEqual(message);
    expect(f.owner.bind).not.toHaveBeenCalled();
    expect(f.owner.close).toHaveBeenCalledOnce();
    expect(f.owner.take).not.toHaveBeenCalled();
    expect(f.bindMcp).not.toHaveBeenCalled();
    expect(f.checkpoints.open).not.toHaveBeenCalled();
    expect(f.conversations.beginGeneration).not.toHaveBeenCalled();
  });
  it('closes after an ambiguous admission without retrying or falling back', async () => {
    const f = setup();
    f.begin.mockRejectedValue(new Error('unknown'));
    await expect(f.send()).rejects.toThrow();
    expect(f.begin).toHaveBeenCalledOnce();
    expect(f.owner.close).toHaveBeenCalledOnce();
    expect(f.conversations.beginGeneration).not.toHaveBeenCalled();
    expect(f.model.streamStep).not.toHaveBeenCalled();
  });
  it('marks a committed turn failed if the approval binding cannot be established', async () => {
    const f = setup();
    f.owner.bind.mockImplementation(() => {
      throw new Error('private');
    });
    await expect(f.send()).rejects.toMatchObject({ status: 503 });
    expect(f.generation.finish).toHaveBeenCalledWith('failed', '');
    expect(f.owner.close).toHaveBeenCalledOnce();
    expect(f.model.streamStep).not.toHaveBeenCalled();
  });
  it('cancels an unread stream and never invokes approval', async () => {
    const f = setup();
    const response = await f.send();
    if (!(response instanceof Response)) throw new Error('Missing SSE');
    await response.body?.cancel();
    await vi.waitFor(() => expect(f.owner.close).toHaveBeenCalledOnce());
    expect(f.owner.bind).toHaveBeenCalledWith(
      {
        conversationId: f.conversation.id,
        assistantId: f.generation.message.id,
      },
      f.generation.reference,
    );
    expect(f.owner.take).not.toHaveBeenCalled();
    expect(f.owner.beforeModel).not.toHaveBeenCalled();
    expect(f.generation.finish).toHaveBeenCalledOnce();
  });
});
