import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type {
  AutomationResult,
  AutomationSpec,
  AutomationSubscription,
} from '@best/contracts';
import { AutomationEngine } from '../../../../../src/modules/agent/automation/engine.service.js';
import type { ModelStepInput } from '../../../../../src/modules/agent/model/model.service.js';

const spec: AutomationSpec = {
  name: '每日认知拓展',
  prompt: '讲一个第一次遇到的概念',
  kind: 'learn',
  cycle: 'daily',
  time: '08:30',
  weekday: 1,
  timezone: 'Asia/Shanghai',
  executor: 'cloud',
  storage: 'cloud',
  action: 'none',
  catchUp: false,
};
const result: AutomationResult = {
  title: '样本偏差',
  summary: '看见遗漏的样本。',
  body: '想象一个机库。',
  alert: false,
};
const owner = 21;
function subscription(
  extras: Partial<AutomationSpec> = {},
): AutomationSubscription {
  return {
    ...spec,
    ...extras,
    id: randomUUID(),
    version: 7,
    enabled: true,
    nextRunAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function fixture(reply: unknown) {
  const controller = new AbortController();
  const signal = controller.signal;
  const skillId = randomUUID();
  const model = {
    id: randomUUID(),
    providerId: 'deepseek',
    modelKey: 'deepseek-flash',
    maxOutputTokens: null,
  };
  const tx = {
    personalSkill: {
      findFirst: vi.fn(async () => ({ id: skillId, version: 2 })),
    },
    cloudFile: { count: vi.fn(async () => 1) },
  };
  const db = {
    $transaction: (f: (tx0: typeof tx) => Promise<unknown>) => f(tx),
  };
  const resolveModel = vi.fn(async () => model);
  const streamStep = vi.fn(async function* (input: ModelStepInput) {
    const commit = await input.beforeSend!(
      input.reference,
      input.messages,
      input.signal,
    );
    commit();
    yield { type: 'text-delta', delta: JSON.stringify(reply) };
    yield { type: 'finish', finishReason: 'stop' };
  });
  const fileId = randomUUID();
  const files = {
    load: vi.fn(async () => [
      { kind: 'text', name: '观测值.txt', text: '响应时间 760ms' },
    ]),
    save: vi.fn(async () => [fileId]),
  };
  const loadSkill = vi.fn(async () => ({
    id: skillId,
    name: '讲授',
    version: 2,
    instructions: '解释适用范围',
  }));
  const service = new AutomationEngine(
    db as never,
    { resolveModel } as never,
    { streamStep } as never,
    files as never,
    { loadSkill } as never,
  );
  return {
    controller,
    signal,
    skillId,
    model,
    tx,
    resolveModel,
    streamStep,
    files,
    fileId,
    loadSkill,
    service,
  };
}

it('creates only a proposed schedule with model-selected cadence and no tool bindings', async () => {
  const { service, signal, streamStep, files } = fixture({
    target: 0,
    patch: {
      kind: 'learn',
      name: spec.name,
      prompt: spec.prompt,
      time: '09:15',
      cycle: 'weekdays',
    },
  });
  const proposal = await service.propose(
    owner,
    '每个工作日 9:15 推送',
    spec.timezone,
    [],
    signal,
  );
  expect(proposal).toEqual({
    spec: { ...spec, time: '09:15', cycle: 'weekdays' },
  });
  expect(streamStep.mock.calls[0][0].tools).toEqual([]);
  expect(files.save).not.toHaveBeenCalled();
});

it('resolves the named subscription from the owner list without transmitting unrelated prompts, file or device IDs', async () => {
  const saved = subscription({
    executor: 'desktop',
    storage: 'project',
    deviceId: randomUUID(),
    projectId: randomUUID(),
    agentId: 'codex',
  });
  const other = subscription({
    name: '营业数据',
    prompt: 'private text',
    fileIds: [randomUUID()],
  });
  const { service, signal, streamStep } = fixture({
    target: 2,
    patch: { time: '10:16' },
  });
  const draft = await service.propose(
    owner,
    '认知拓展改为上午10点16分',
    spec.timezone,
    [other, saved],
    signal,
  );
  expect(draft).toMatchObject({
    subscriptionId: saved.id,
    version: 7,
    spec: {
      deviceId: saved.deviceId,
      projectId: saved.projectId,
      agentId: 'codex',
      storage: 'project',
      time: '10:16',
    },
  });
  const human = JSON.stringify(streamStep.mock.calls[0][0].messages[1]);
  for (const privateField of [
    other.prompt,
    other.fileIds![0],
    saved.id,
    saved.deviceId!,
    saved.projectId!,
  ])
    expect(human).not.toContain(privateField);
});

it('applies schedule edits without exposing MCP bindings or accepting model-supplied arguments', async () => {
  const saved = subscription({
    mcp: {
      connectionId: randomUUID(),
      serviceId: randomUUID(),
      toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
      revision: 2,
      args: '{"server":"private-host"}',
    },
  });
  const { service, signal, streamStep } = fixture({
    target: 1,
    patch: { time: '10:00' },
  });
  const proposal = await service.propose(
    owner,
    '改为10点',
    spec.timezone,
    [saved],
    signal,
    saved.id,
  );
  expect(proposal.spec.mcp).toEqual(saved.mcp);
  const payload = JSON.stringify(streamStep.mock.calls[0][0].messages);
  expect(payload).not.toContain('private-host');
  expect(payload).not.toContain(saved.mcp!.toolId);
  const other = fixture({ target: 1, patch: { mcp: saved.mcp } });
  await expect(
    other.service.propose(
      owner,
      '调整订阅',
      spec.timezone,
      [saved],
      signal,
      saved.id,
    ),
  ).rejects.toThrow();
});

it('refuses an unknown target, ambiguous name or invented binding', async () => {
  for (const reply of [
    { target: 1, patch: { time: '07:30' } },
    { target: 3, patch: { time: '07:30' } },
    { target: 0, patch: { ...spec, fileIds: [randomUUID()] } },
  ]) {
    const { service, signal } = fixture(reply);
    await expect(
      service.propose(
        owner,
        '改时间',
        spec.timezone,
        [subscription(), subscription()],
        signal,
      ),
    ).rejects.toThrow();
  }
});

it('uses only selected cloud files and current enabled skill, checks alert evidence and defers file publication', async () => {
  const { service, signal, files, skillId, loadSkill, tx, streamStep, fileId } =
    fixture({ ...result, alert: true, evidence: '响应时间 760ms' });
  const inputFileId = randomUUID();
  const output = await service.run(
    owner,
    { ...spec, kind: 'service', skillId, fileIds: [inputFileId] },
    [],
    signal,
    true,
  );
  expect(output.alert).toBe(true);
  expect(output.body).toContain('响应时间 760ms');
  expect(files.load).toHaveBeenCalledWith(tx, owner, [inputFileId]);
  expect(loadSkill).toHaveBeenCalledWith(
    owner,
    { id: skillId, version: 2 },
    false,
    signal,
  );
  const input = JSON.stringify(streamStep.mock.calls[0][0].messages);
  expect(input).toContain('解释适用范围');
  expect(input).toContain('响应时间 760ms');
  expect(input).not.toContain(inputFileId);
  expect(files.save).not.toHaveBeenCalled();
  const archived = await service.archive(tx as never, owner, output, signal);
  expect(files.save).toHaveBeenCalledWith(
    tx,
    owner,
    [{ kind: 'text', name: '样本偏差.md', text: output.body }],
    'generated',
  );
  expect(archived).toEqual({ ...output, fileId, fileName: '样本偏差.md' });
});

it('does not invent measurements or open alerts when source data is missing', async () => {
  const { service, signal, streamStep } = fixture({ ...result, alert: true });
  const output = await service.run(
    owner,
    {
      ...spec,
      kind: 'service',
      sources: 'https://internal.example.test',
      prompt: '超过 500ms 就告警',
    },
    [],
    signal,
    true,
  );
  expect(output.title).toContain('待补充数据');
  expect(output.alert).toBe(false);
  expect(streamStep).not.toHaveBeenCalled();
});

it('recognizes actual measurements supplied inline and still requires a verifiable source quote', async () => {
  const { service, signal } = fixture({
    ...result,
    alert: true,
    evidence: '实测响应时间 850ms',
  });
  const generated = await service.run(
    owner,
    {
      ...spec,
      kind: 'service',
      prompt: '实测响应时间 850ms。高于 500ms 通知我。',
      storage: 'none',
    },
    [],
    signal,
  );
  expect(generated.alert).toBe(true);
  expect(generated.body).toContain('实测响应时间 850ms');
});

it('permits omitted alert only on lessons while keeping monitoring strict', async () => {
  const article = { title: result.title, summary: result.summary, body: result.body };
  const { service, signal } = fixture(article);
  expect(await service.run(owner, spec, [], signal, true)).toEqual({ ...article, alert: false });
  const monitoring = fixture(article);
  await expect(monitoring.service.run(
    owner, { ...spec, kind: 'service', sources: '实测延迟 800ms' }, [], monitoring.signal, true,
  )).rejects.toThrow();
  const invalid = fixture({ ...article, alert: 'false' });
  await expect(invalid.service.run(owner, spec, [], invalid.signal, true)).rejects.toThrow();
  const alert = fixture(article);
  await expect(alert.service.run(owner, { ...spec, action: 'alert' }, [], alert.signal, true)).rejects.toThrow();
});

it('accepts an empty optional citation only for a non-alert report', async () => {
  for (const evidence of [null, '']) {
    const { service, signal } = fixture({ ...result, evidence });
    expect(await service.run(owner, spec, [], signal, true)).toEqual(result);
    const other = fixture({ ...result, evidence, alert: true });
    await expect(other.service.run(owner, spec, [], other.signal, true)).rejects.toThrow();
  }
});

it('rejects false alert evidence, duplicate articles and model-supplied file IDs before writing', async () => {
  for (const reply of [
    { ...result, alert: true, evidence: '超时 800ms' },
    { ...result, fileId: randomUUID() },
    result,
  ]) {
    const { service, signal, files } = fixture(reply);
    await expect(
      service.run(
        owner,
        { ...spec, sources: '本期响应时间为 36ms' },
        reply === result ? [result] : [],
        signal,
      ),
    ).rejects.toThrow();
    expect(files.save).not.toHaveBeenCalled();
  }
});

it('rechecks model grants and file ownership immediately before sending', async () => {
  const { service, signal, tx, files, resolveModel, model } = fixture(result);
  tx.cloudFile.count.mockResolvedValueOnce(0);
  await expect(
    service.run(owner, { ...spec, fileIds: [randomUUID()] }, [], signal),
  ).rejects.toThrow();
  resolveModel
    .mockResolvedValueOnce(model)
    .mockResolvedValueOnce({ ...model, providerId: 'changed' });
  await expect(service.run(owner, spec, [], signal)).rejects.toThrow();
  expect(files.save).not.toHaveBeenCalled();
});

it('stops an aborted run without contacting the model or reading files', async () => {
  const { service, signal, controller, streamStep, files } = fixture(result);
  controller.abort();
  await expect(
    service.run(owner, { ...spec, fileIds: [randomUUID()] }, [], signal),
  ).rejects.toThrow();
  expect(files.load).not.toHaveBeenCalled();
  expect(streamStep).not.toHaveBeenCalled();
});
