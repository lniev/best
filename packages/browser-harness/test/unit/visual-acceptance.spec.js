import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareVisualAcceptance } from '../../dist/index.js';

const both = { browserTool: 'browser_navigate', computerTool: 'local', canSeeImages: true };

test('activate visual acceptance for UI design and repair requests', () => {
  const cases = [
    ['优化这个页面', 'browser'],
    ['实现一个登录页', 'browser'],
    ['把按钮改成蓝色', 'browser'],
    ['修复页面上被截断的提交按钮', 'browser'],
    ['fix the overlapping buttons on the settings page', 'browser'],
    ['修复页面样式', 'browser'],
    ['改一下按钮位置', 'browser'],
    ['登录页按钮被挡住了', 'browser'],
    ['检查这个页面的布局，不改代码', 'browser'],
    ['把这个弹窗左移一点', 'browser'],
    ['build a landing page', 'browser'],
    ['fix clipped buttons', 'browser'],
  ];
  for (const [prompt, target] of cases) {
    const r = prepareVisualAcceptance({ ...both, prompt });
    assert.ok(r, prompt);
    assert.equal(r.target, target, prompt);
    assert.ok(r.instructions.includes('browser_navigate'), prompt);
  }
});

test('short visual follow-up uses previous context only when it is visual', () => {
  const prev = '把按钮改成蓝色';
  const r = prepareVisualAcceptance({ ...both, prompt: '再靠左一点', previousPrompt: prev });
  assert.equal(r?.target, 'browser');
  assert.equal(prepareVisualAcceptance({ ...both, prompt: '再靠左一点' }), undefined);
  assert.equal(
    prepareVisualAcceptance({ ...both, prompt: '再靠左一点', previousPrompt: '帮忙写一个排序函数' }),
    undefined,
  );
});

test('do not activate for non-visual tasks, opt-outs or missing tools', () => {
  const prompts = [
    '什么是响应式布局？',
    '修复后端的登录接口报错',
    '只填写这个表单',
    '运行页面组件的单元测试',
    '只运行构建',
    '修复页面，不要截图',
    '给一个按钮配色的方案即可',
    '不要打开浏览器，把按钮改成蓝色',
    '优化首页，不要进行截图',
    'fix button, don\'t take screenshots',
    '修复页面，跳过视觉验收',
    '只给优化页面的方案',
    '打开网页帮我查询汇率',
    '修复界面后输入密码 123456',
  ];
  for (const prompt of prompts) {
    assert.equal(prepareVisualAcceptance({ ...both, prompt }), undefined, prompt);
  }
  assert.equal(prepareVisualAcceptance({ prompt: '把按钮改成蓝色' }), undefined);
  assert.equal(prepareVisualAcceptance({ prompt: '把按钮改成蓝色', browserTool: '  ' }), undefined);
});

test('local browser tool name follows argument and never echoes user text', () => {
  const prompt = '修复 https://example.com 页面上按钮被截断的问题';
  const r = prepareVisualAcceptance({ prompt, browserTool: 'custom_mcp__browser' });
  assert.equal(r?.target, 'browser');
  assert.ok(r.instructions.includes('custom_mcp__browser'));
  assert.ok(!r.instructions.includes(prompt));
  assert.ok(!r.instructions.includes('example.com'));
  assert.ok(!r.instructions.includes('browser_navigate'));
  // An explicit token prompt is not routed at all.
  assert.equal(
    prepareVisualAcceptance({ ...both, prompt: '修复页面，令牌是 hunter2-secret-value，按钮被截断' }),
    undefined,
  );
});

test('cloud browser_use and computer_use use their own guidance', () => {
  const page = prepareVisualAcceptance({ browserTool: 'browser_use', prompt: '把按钮改成蓝色' });
  assert.equal(page?.target, 'browser');
  assert.ok(page.instructions.includes('browser_use'));
  assert.ok(!page.instructions.includes('computer_use'));
  assert.ok(!page.instructions.includes('save=false'));

  const cloud = prepareVisualAcceptance({ computerTool: 'cloud', prompt: '把按钮改成蓝色' });
  assert.equal(cloud?.target, 'computer');
  assert.ok(cloud.instructions.includes('computer_use'));
  assert.ok(!cloud.instructions.includes('save=false'));
  assert.equal(prepareVisualAcceptance({ prompt: '把按钮改成蓝色', computerTool: 'cloud', browserTool: 'browser_use' })?.target, 'browser');

  const local = prepareVisualAcceptance({ computerTool: 'local', prompt: '在 Mac 桌面应用里把按钮改成蓝色' });
  assert.equal(local?.target, 'computer');
  assert.ok(local.instructions.includes('cua_run_code'));
  assert.ok(!local.instructions.includes('computer_use'));
  assert.ok(!local.instructions.includes('browser_navigate'));

  const agentOnly = prepareVisualAcceptance({ prompt: '把按钮改成蓝色', browserTool: undefined, computerTool: undefined });
  assert.equal(agentOnly, undefined);
});

test('local computer only activates for desktop-native tasks', () => {
  const desktop = prepareVisualAcceptance({
    prompt: '在 Mac 桌面应用里检查按钮被遮挡的问题',
    computerTool: 'local',
  });
  assert.equal(desktop?.target, 'computer');
  assert.ok(desktop.instructions.includes('cua_run_code'));
  const localBrowser = prepareVisualAcceptance({ browserTool: 'browser_navigate', prompt: '把按钮改成蓝色' });
  assert.equal(localBrowser?.target, 'browser');
  assert.ok(localBrowser.instructions.includes('save=false'));
  assert.equal(
    prepareVisualAcceptance({ prompt: '检查设置页的布局', computerTool: 'local' }),
    undefined,
  );
  assert.equal(
    prepareVisualAcceptance({ prompt: '修复页面，检查按钮样式', computerTool: 'local' }),
    undefined,
  );
});

test('screenshot opt-out wins over previous visual context', () => {
  assert.equal(
    prepareVisualAcceptance({ ...both, prompt: '修复页面，不要截图', previousPrompt: '把按钮改成蓝色' }),
    undefined,
  );
  assert.equal(prepareVisualAcceptance({ ...both, prompt: '再靠左一点', previousPrompt: '把按钮改成蓝色' })?.target, 'browser');
  assert.equal(
    prepareVisualAcceptance({ ...both, prompt: '再靠左一点', previousPrompt: '修复页面，不要截图' }),
    undefined,
  );
});

test('do not activate for non-visual implementation, data and API tasks', () => {
  const prompts = [
    '解释后端计算颜色的函数',
    '只填表',
    '调用普通 API 获取用户列表',
    'just fill the table',
    'call the regular API to list users',
  ];
  for (const prompt of prompts) {
    assert.equal(prepareVisualAcceptance({ ...both, prompt }), undefined, prompt);
  }
});

test('activate for modal, page polish and english UI creation requests', () => {
  const cases = [
    ['优化这个页面', 'browser'],
    ['把弹窗改成居中显示', 'browser'],
    ['修复弹窗样式', 'browser'],
    ['Create a modal for editing profile', 'browser'],
    ['Create a new UI for the dashboard', 'browser'],
  ];
  for (const [prompt, target] of cases) {
    const r = prepareVisualAcceptance({ ...both, prompt });
    assert.ok(r, prompt);
    assert.equal(r.target, target, prompt);
  }
  assert.equal(prepareVisualAcceptance({ prompt: '修复弹窗样式', computerTool: 'local' }), undefined);
  assert.equal(
    prepareVisualAcceptance({ prompt: 'Create a new UI for the dashboard', computerTool: 'local' }),
    undefined,
  );
  const desktopSettings = prepareVisualAcceptance({
    ...both,
    prompt: '在桌面应用设置页面检查按钮',
  });
  assert.equal(desktopSettings?.target, 'computer');
  assert.ok(desktopSettings.instructions.includes('cua_run_code'));
});

test('canSeeImages false guides local browser and computer tools without screenshots', () => {
  const blindBrowser = prepareVisualAcceptance({
    ...both,
    canSeeImages: false,
    browserTool: 'browser_navigate',
    prompt: '把按钮改成蓝色',
  });
  assert.equal(blindBrowser?.target, 'browser');
  assert.ok(!blindBrowser.instructions.includes('op=screenshot'));
  assert.ok(blindBrowser.instructions.includes('不主动要求截图'));
  assert.ok(blindBrowser.instructions.includes('结构校验'));

  const blindDesktop = prepareVisualAcceptance({
    ...both,
    canSeeImages: false,
    computerTool: 'local',
    prompt: '在 Mac 桌面应用里把按钮改成蓝色',
  });
  assert.equal(blindDesktop?.target, 'computer');
  assert.ok(blindDesktop.instructions.includes('cua_run_code'));
  assert.ok(!blindDesktop.instructions.includes('getScreenshot'));
  assert.ok(blindDesktop.instructions.includes('辅助功能树'));
});

test('does not activate for truncated logs, token repair urls or advice-only popups', () => {
  for (const prompt of [
    '这段日志被截断了',
    '修复页面 https://example.test?token=xxx',
    '优化这个弹窗，只给建议',
  ]) {
    assert.equal(prepareVisualAcceptance({ ...both, prompt }), undefined, prompt);
  }
  assert.equal(
    prepareVisualAcceptance({ ...both, prompt: '再靠左一点', previousPrompt: '在 Mac 桌面应用里把按钮改成蓝色' })?.target,
    'computer',
  );
});
