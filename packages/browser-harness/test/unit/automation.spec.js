import assert from 'node:assert/strict';
import test from 'node:test';
import { Automation } from '../../dist/index.js';
import { remoteBrowserActionSchema } from '@best/contracts';

const state = (n, extra = '') =>
  '订单\nhttps://example.org/\n正文：' +
  (n ? '完成' : '待提交') +
  '\n操作元素：\ne_' +
  n +
  ' [点击] 查询' +
  extra;
function fixture() {
  let n = 0;
  const calls = [];
  const agent = new Automation(
    async (a) => {
      calls.push(a);
      if (a.op === 'click') {
        n++;
        return state(n);
      }
      if (a.op === 'verify') return '验证未通过';
      if (a.op === 'screenshot') return { text: '截图', image: { mimeType: 'image/png', data: 'AQID' } };
      return state(n);
    },
    () => {},
  );
  return { agent, calls };
}
test('batch resolves a fresh label and stops at a failed verification without replaying the write', async () => {
  const { agent, calls } = fixture();
  await agent.execute({ op: 'read' });
  await assert.rejects(
    agent.execute({
      op: 'batch',
      steps: [
        { op: 'click', label: '查询' },
        { op: 'verify', text: '不存在' },
        { op: 'click', label: '查询' },
      ],
    }),
    /第 2 步/,
  );
  assert.equal(calls.filter((x) => x.op === 'click').length, 1);
  assert.equal(calls.find((x) => x.op === 'click').ref, 'e_0');
  const change = await agent.execute({ op: 'changes' });
  assert.match(change, /\+ 完成/);
  assert.match(change, /- 待提交/);
});
test('read-only expressions cannot reach host objects or modify the snapshot', async () => {
  const { agent } = fixture();
  assert.equal(
    await agent.execute({ op: 'js', text: 'page.elements.filter(e=>e.kind==="click").map(e=>e.label)' }),
    '["查询"]',
  );
  for (const text of [
    'process.env',
    'page.constructor',
    'page.text="x"',
    'page.elements.map(e=>e.__proto__)',
    'globalThis.document',
    '(()=>1)()',
  ]) {
    await assert.rejects(agent.execute({ op: 'js', text }));
  }
});
test('recording replays a frame without another browser action or retaining input values', async () => {
  const { agent, calls } = fixture();
  await agent.execute({ op: 'record', text: 'start' });
  await agent.execute({ op: 'read' });
  await agent.execute({ op: 'fill', text: 'do-not-log' });
  const count = calls.length;
  assert.equal((await agent.execute({ op: 'replay', text: '1' })).image.data, 'AQID');
  assert.doesNotMatch(await agent.execute({ op: 'replay' }), /do-not-log/);
  assert.equal(calls.length, count);
  agent.dispose();
  await assert.rejects(agent.execute({ op: 'replay' }));
});
test('remote jobs cannot smuggle file operations, nested batches, or raw scripts', () => {
  for (const a of [
    { op: 'upload' },
    { op: 'download' },
    { op: 'screenshot', save: true },
    { op: 'batch', steps: [{ op: 'upload' }] },
    { op: 'batch', steps: [{ op: 'batch', steps: [] }] },
    { op: 'cdp', text: 'Runtime.evaluate' },
  ]) {
    assert.equal(remoteBrowserActionSchema.safeParse(a).success, false);
  }
});

function formHarness(update) {
  const calls = [];
  let key = 1;
  const engine = new Automation(
    async (action, options) => {
      calls.push([action, options]);
      if (action.op === 'read')
        return state(
          calls.length,
          '\ne_' + calls.length + '_1 [填写] 姓名\ne_' + calls.length + '_2 [选择] 城市 [上海 | 苏州]',
        );
      if (update) await update(action, options, () => key++);
      return action.op === 'wait' ? '等待成功。' : '已执行。';
    },
    () => {},
    undefined,
    () => String(key),
  );
  return { calls, engine };
}
const plan = { op: 'form', fields: { 姓名: 'Atlas', 城市: '苏州' }, submit: '查询', waitFor: '已保存' };
test('one form tool dispatch uses two snapshots, reads back all fields, and clicks exactly once', async () => {
  const { engine, calls } = formHarness();
  assert.match(await engine.execute(plan), /已验证/);
  assert.deepEqual(
    calls.map(([a]) => a.op),
    ['read', 'fill', 'select', 'read', 'click', 'wait'],
  );
  const [click, opts] = calls[4];
  assert.equal(opts.submitLabel, '查询');
  assert.equal(click.ref, 'e_4');
  assert.deepEqual(
    opts.confirm.map((item) => [item.ref, item.text]),
    [
      ['e_4_1', 'Atlas'],
      ['e_4_2', '苏州'],
    ],
  );
  assert.doesNotMatch(await engine.execute({ op: 'replay' }), /Atlas|苏州/);
});
test('fill only never submits and rejects missing or ambiguous input before writing', async () => {
  const { engine, calls } = formHarness();
  await engine.execute({ op: 'form', fields: plan.fields });
  assert(!calls.some(([a]) => a.op === 'click'));
  assert.equal(calls.at(-1)[1].confirm.length, 2);
  const fresh = formHarness();
  await assert.rejects(fresh.engine.execute({ ...plan, fields: { 姓名: 'Atlas', 密码: 'never' } }));
  assert.deepEqual(
    fresh.calls.map(([a]) => a.op),
    ['read'],
  );
  const duplicate = new Automation(
    async (a) => {
      assert.equal(a.op, 'read');
      return state(1, '\ne_a [填写] 姓名\ne_b [填写] 姓名');
    },
    () => {},
  );
  await assert.rejects(duplicate.execute({ op: 'form', fields: { 姓名: 'Atlas' } }));
});
test('same-url replacement aborts the form; an uncertain response never resubmits', async () => {
  const switched = formHarness((a, _opts, navigate) => {
    if (a.op === 'fill') navigate();
  });
  await assert.rejects(switched.engine.execute(plan), /切换/);
  assert(!switched.calls.some(([a]) => a.op === 'click'));
  const timedOut = formHarness((a) => {
    if (a.op === 'wait') throw new Error('timeout');
  });
  await assert.rejects(timedOut.engine.execute(plan), /禁止重复/);
  assert.equal(timedOut.calls.filter(([a]) => a.op === 'click').length, 1);
  assert.equal(remoteBrowserActionSchema.safeParse(plan).success, true);
  assert.equal(remoteBrowserActionSchema.safeParse({ ...plan, save: true }).success, false);
});
