import { randomBytes, randomUUID } from 'node:crypto';
import { ChatService } from '../../../../../src/modules/agent/chat/chat.service.js';
import { CloudComputerBroker } from '../../../../../src/modules/agent/computer-use/broker.js';
import type { ConversationService } from '../../../../../src/modules/agent/conversation/conversation.service.js';
import { DeepAgentService } from '../../../../../src/modules/agent/runtime/deep-agent.service.js';
import { chatFixture } from '../../../../chat.fixture.js';

function requestWindows(f: ReturnType<typeof chatFixture>) {
  f.model.streamStep.mockImplementationOnce(async function* () {
    yield {
      type: 'tool-call',
      toolCallId: 'find',
      toolName: 'computer_use',
      input: { action: 'windows', app: 'PrivateDemo' },
    } as const;
    yield { type: 'finish', finishReason: 'tool-calls' } as const;
  });
}

function setup(broker?: CloudComputerBroker) {
  const f = chatFixture();
  const deviceId = randomUUID();
  const disconnect = new AbortController();
  const round = {
    invoke: vi.fn(async () => ({ ok: true, text: 'private window' })),
    signal: disconnect.signal,
    close: vi.fn(),
  };
  const mcpMock = { open: vi.fn() };
  const jobsMock = {};
  const sessionsMock = { closing: false };
  const brokerMock = {
    list: vi.fn(() => ({ list: [{ id: deviceId, name: 'Mac' }] })),
    claimProject: vi.fn(),
    open: vi.fn(() => round),
  };
  const chat = new ChatService(
    f.conversations as unknown as ConversationService,
    f.model,
    new DeepAgentService(f.model, [], f.checkpoints),
    f.skills,
    f.zev,
    mcpMock as unknown as ConstructorParameters<typeof ChatService>[5],
    undefined,
    jobsMock as unknown as ConstructorParameters<typeof ChatService>[7],
    sessionsMock as unknown as ConstructorParameters<typeof ChatService>[8],
    (broker ?? brokerMock) as unknown as ConstructorParameters<
      typeof ChatService
    >[9],
  );
  const context = {
    login: { userId: 42, sessionId: randomUUID() },
    signal: new AbortController().signal,
    lifecycle: { detach: vi.fn(() => true), close: vi.fn() },
  };
  const body = { ...f.input, computerDeviceId: deviceId };
  Object.assign(f.generation, { bindMcp: vi.fn() });
  async function send() {
    return chat.send(42, f.conversation.id, body, context);
  }
  return {
    f,
    chat,
    context,
    body,
    deviceId,
    disconnect,
    round,
    mcpMock,
    brokerMock,
    send,
  };
}

function assertNotAdmitted({
  f,
  brokerMock,
  mcpMock,
}: ReturnType<typeof setup>) {
  expect(brokerMock.open).not.toHaveBeenCalled();
  expect(f.conversations.beginGeneration).not.toHaveBeenCalled();
  expect(f.model.streamStep).not.toHaveBeenCalled();
  expect(mcpMock.open).not.toHaveBeenCalled();
}

describe('ChatService computer use', () => {
  it('opens the selected device and never leaks the private result', async () => {
    const { f, context, deviceId, round, mcpMock, brokerMock, send } = setup();
    requestWindows(f);
    const response = await send();
    if (!(response instanceof Response)) throw new Error('Expected stream');
    const output = await response.text();
    expect(output).toContain('"type":"finish"');
    expect(output).toContain('操作电脑');
    expect(output).not.toContain('private window');
    expect(output).not.toContain('PrivateDemo');
    expect(f.generation.finish).toHaveBeenCalledWith(
      'completed',
      expect.any(String),
      expect.anything(),
    );
    expect(brokerMock.open).toHaveBeenCalledTimes(1);
    expect(brokerMock.open).toHaveBeenCalledWith(
      42,
      deviceId,
      f.conversation.id,
      f.generation.message.id,
      expect.any(AbortSignal),
    );
    expect(round.invoke).toHaveBeenCalledTimes(1);
    expect(round.close).toHaveBeenCalledTimes(1);
    expect(context.lifecycle.close).toHaveBeenCalledTimes(1);
    expect(f.checkpoints.open).not.toHaveBeenCalled();
    expect(mcpMock.open).not.toHaveBeenCalled();
    expect(f.conversations.beginGeneration.mock.calls[0]).toHaveLength(5);
    expect(
      f.conversations.beginGeneration.mock.calls[0]![4],
    ).not.toHaveProperty('runOwner');
    expect(f.model.streamStep).toHaveBeenCalledTimes(2);
  });

  it('rejects a missing lifecycle', async () => {
    const s = setup();
    const { lifecycle: _lifecycle, ...missing } = s.context;
    await expect(
      s.chat.send(42, s.f.conversation.id, s.body, missing),
    ).rejects.toThrow();
    assertNotAdmitted(s);
  });

  it('rejects an existing claim or run owner', async () => {
    const s = setup();
    for (const extra of [{ claim: vi.fn() }, { runOwner: randomUUID() }]) {
      await expect(
        s.chat.send(42, s.f.conversation.id, s.body, {
          ...s.context,
          ...extra,
        }),
      ).rejects.toThrow();
    }
    assertNotAdmitted(s);
  });

  it('rejects an unknown device', async () => {
    const s = setup();
    s.brokerMock.list.mockReturnValueOnce({ list: [] });
    await expect(s.send()).rejects.toThrow();
    assertNotAdmitted(s);
  });

  it('releases an unlisted file channel on failed or duplicate admission', async () => {
    const broker = new CloudComputerBroker();
    try {
      const s = setup(broker);
      const { login } = s.context;
      const conversationId = s.f.conversation.id;
      const device = {
        id: s.deviceId,
        name: 'project',
        kind: 'project' as const,
        conversationId,
      };
      const close = vi.fn();
      broker.register(
        login,
        device,
        randomBytes(32).toString('base64url'),
        close,
      );
      s.f.conversations.beginGeneration.mockRejectedValueOnce(
        new Error('failed'),
      );
      await expect(s.send()).rejects.toThrow('failed');
      expect(close).toHaveBeenCalledTimes(1);
      broker.register(
        login,
        device,
        randomBytes(32).toString('base64url'),
        close,
      );
      s.f.conversations.beginGeneration.mockResolvedValueOnce({
        kind: 'duplicate',
        message: s.f.generation.message,
      });
      expect(await s.send()).toBe(s.f.generation.message);
      expect(close).toHaveBeenCalledTimes(2);
      await expect(s.send()).rejects.toThrow();
      expect(s.f.conversations.beginGeneration).toHaveBeenCalledTimes(2);
      expect(s.f.model.streamStep).not.toHaveBeenCalled();
    } finally {
      broker.onModuleDestroy();
    }
  });

  it('rejects a user mismatch', async () => {
    const s = setup();
    await expect(
      s.chat.send(7, s.f.conversation.id, s.body, s.context),
    ).rejects.toThrow();
    assertNotAdmitted(s);
  });

  it('rejects mixed retry and selection fields', async () => {
    const s = setup();
    const extras = [
      { retryOf: randomUUID() },
      { pluginSelection: {} },
      {
        mcpSelection: { toolIds: ['mcp.t00000000000000000000000000000001@1'] },
      },
    ];
    for (const extra of extras) {
      await expect(
        s.chat.send(
          42,
          s.f.conversation.id,
          { ...s.body, ...extra },
          s.context,
        ),
      ).rejects.toThrow();
    }
    assertNotAdmitted(s);
  });

  it('does not open a device for a duplicate generation', async () => {
    const s = setup();
    s.f.conversations.beginGeneration.mockResolvedValueOnce({
      kind: 'duplicate',
      message: s.f.generation.message,
    });
    const result = await s.send();
    expect(result).toBe(s.f.generation.message);
    expect(s.brokerMock.open).not.toHaveBeenCalled();
    expect(s.mcpMock.open).not.toHaveBeenCalled();
    expect(s.f.model.streamStep).not.toHaveBeenCalled();
  });

  it('stops mid-action on disconnect without a late model call', async () => {
    const s = setup();
    const { f, disconnect, round } = s;
    requestWindows(f);
    round.invoke.mockImplementationOnce(async () => {
      disconnect.abort();
      return { ok: true, text: 'private late' };
    });
    const response = await s.send();
    if (!(response instanceof Response)) throw new Error('Expected stream');
    const output = await response.text();
    expect(f.model.streamStep).toHaveBeenCalledTimes(1);
    expect(output).not.toContain('private late');
    expect(
      f.generation.finish.mock.calls.some(([status]) => status === 'completed'),
    ).toBe(false);
    expect(
      f.generation.finish.mock.calls.some(([status]) => status === 'failed'),
    ).toBe(true);
    expect(round.close).toHaveBeenCalledTimes(1);
    expect(s.brokerMock.open).toHaveBeenCalledTimes(1);
  });

  it('rejects backgrounding a real broker round', async () => {
    const broker = new CloudComputerBroker();
    try {
      const s = setup(broker);
      requestWindows(s.f);
      const key = randomBytes(32).toString('base64url');
      const login = { userId: 42, sessionId: randomUUID() };
      broker.register(
        login,
        { id: s.deviceId, name: 'Test Mac' },
        key,
        () => {},
      );
      const response = await s.send();
      if (!(response instanceof Response)) throw new Error('Expected stream');
      const events = response.text();
      const { job } = await broker.poll(
        login,
        s.deviceId,
        key,
        new AbortController().signal,
      );
      if (!job) throw new Error('Expected job');
      expect(job.action).toMatchObject({
        action: 'windows',
        app: 'PrivateDemo',
      });
      await expect(
        s.chat.control(s.context.login, s.f.conversation.id, {
          action: 'background',
          assistantId: job.assistantId,
        }),
      ).resolves.toBe(false);
      expect(s.context.lifecycle.detach).not.toHaveBeenCalled();
      broker.reply(login, s.deviceId, key, {
        id: job.id,
        assistantId: job.assistantId,
        result: { ok: true, text: 'private window' },
      });
      const output = await events;
      expect(output).toContain('"type":"finish"');
      expect(output).not.toContain('private window');
      expect(
        JSON.stringify(s.f.model.streamStep.mock.calls[1]![0].messages),
      ).toContain('private window');
    } finally {
      broker.onModuleDestroy();
    }
  });

  it('attaches visual acceptance only to the browser_use descriptions', async () => {
    const s = setup();
    const question =
      '请修复 http://localhost:3100/settings 页面按钮文字被裁切的问题';
    Object.assign(s.round, { browser: true });
    s.f.generation.question = question;
    s.body.content = question;
    const response = await s.send();
    if (!(response instanceof Response)) throw new Error('Expected stream');
    const output = await response.text();
    const [call] = s.f.model.streamStep.mock.calls[0]!;
    const tools = call.tools;
    const description = tools.find(
      (tool) => tool.name === 'browser_use',
    )!.description;
    const header = /^\[Everon 内置技能 · 视觉验收\]/;
    expect(description).toMatch(header);
    expect(description.match(/\[Everon 内置技能 · 视觉验收\]/g)).toHaveLength(1);
    expect(description).toContain('screenshot');
    expect(description).not.toMatch(/\bsave\s*=\s*(?:true|false)/i);
    expect(description).not.toContain('http://localhost:3100/settings');
    expect(JSON.stringify(call.messages)).toContain(question);
    expect(JSON.stringify(call.messages)).not.toContain('视觉验收');
    expect(output).not.toContain('视觉验收');
    expect(s.round.invoke).not.toHaveBeenCalled();

    const plain = setup();
    Object.assign(plain.round, { browser: true });
    const res = await plain.send();
    if (!(res instanceof Response)) throw new Error('Expected stream');
    await res.text();
    const [next] = plain.f.model.streamStep.mock.calls[0]!;
    const browser = next.tools.find((tool) => tool.name === 'browser_use')!;
    expect(browser.description).not.toContain('视觉验收');
    expect(JSON.stringify(next.messages)).not.toContain('视觉验收');
  });

  it('attaches visual acceptance to each computer_use step', async () => {
    const { f, body, round, brokerMock, send } = setup();
    f.generation.question =
      '请操作 Mac 上已打开的桌面应用，检查窗口按钮文字被遮挡的问题';
    body.content = f.generation.question;
    requestWindows(f);
    const response = await send();
    if (!(response instanceof Response)) throw new Error('Expected stream');
    await response.text();
    expect(f.model.streamStep).toHaveBeenCalledTimes(2);
    for (const [step] of f.model.streamStep.mock.calls) {
      const tools = step.tools;
      expect(tools.map((tool) => tool.name)).toEqual(['computer_use']);
      const description = tools[0]!.description;
      expect(description).toMatch(/^\[Everon 内置技能 · 视觉验收\]/);
      expect(description.match(/\[Everon 内置技能 · 视觉验收\]/g)).toHaveLength(
        1,
      );
    }
    expect(round.invoke).toHaveBeenCalledTimes(1);
    expect(round.invoke).toHaveBeenCalledWith(
      { action: 'windows', app: 'PrivateDemo' },
      expect.any(AbortSignal),
    );
    expect(brokerMock.open).toHaveBeenCalledTimes(1);
  });
});
