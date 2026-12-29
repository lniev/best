import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tiktoken } from 'js-tiktoken/lite';
import ranks from 'js-tiktoken/ranks/o200k_base';
import { createMcpTokenEstimator, estimateMcpTokens } from '../../dist/index.js';

const workerPath = new URL('../../dist/token-worker.js', import.meta.url);

function expected(tools) {
  const encoding = new Tiktoken(ranks);
  const text = JSON.stringify(
    tools.map(({ name, description, inputSchema }) => ({
      name,
      ...(description !== undefined && { description }),
      inputSchema,
    })),
  );
  return encoding.encode(text, [], []).length;
}

const sample = [
  {
    name: '查询天气',
    description: '查询城市天气，支持“晴/雨”与🌧️等特殊符号：<>&"\'',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string', description: '城市名，如 北京' } },
      required: ['city'],
    },
  },
];

test('空列表返回 0，计数只取决于 name、description、inputSchema', async () => {
  const estimator = createMcpTokenEstimator(workerPath);
  try {
    assert.equal(await estimator.estimate([]), 0);
    const base = await estimator.estimate(sample);
    assert.equal(base, expected(sample));
    const withNoise = [
      {
        ...sample[0],
        annotations: { readOnlyHint: true },
        title: '天气',
        outputSchema: { type: 'object', properties: { huge: { type: 'string' } } },
        extra: 'x'.repeat(5000),
      },
    ];
    assert.equal(await estimator.estimate(withNoise), base);
  } finally {
    estimator.clear();
  }
});

test('中文与特殊符号按 worker 结果计数，超长或缺 schema 返回 undefined', async () => {
  const estimator = createMcpTokenEstimator(workerPath);
  try {
    const count = await estimator.estimate(sample);
    assert.equal(typeof count, 'number');
    assert.ok(count > 0);
    assert.equal(count, expected(sample));

    const huge = [
      {
        name: '大工具',
        description: '长'.repeat(200 * 1024),
        inputSchema: { type: 'object' },
      },
    ];
    assert.equal(await estimator.estimate(huge), undefined);

    const missing = [{ name: 'no-schema' }];
    assert.equal(await estimator.estimate(missing), undefined);

    const globalCount = await estimateMcpTokens(sample);
    assert.equal(globalCount, expected(sample));
  } finally {
    estimator.clear();
  }
});

test('并发请求后立即 clear 不会挂起旧请求，之后相同定义可再次计算', async () => {
  const estimator = createMcpTokenEstimator(workerPath);
  try {
    const tools = Array.from({ length: 12 }, (_, index) => ({
      name: `工具_${index}`,
      description: `第 ${index} 个工具：${'示例'.repeat(index + 1)} ~ !@#`,
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string', description: `参数 ${index}` } },
      },
    }));
    const pending = tools.map((tool) => estimator.estimate([tool]));
    estimator.clear();
    const results = await Promise.all(pending);
    for (const value of results) assert.equal(value, undefined);

    const retry = await estimator.estimate(sample);
    assert.equal(retry, expected(sample));
  } finally {
    estimator.clear();
  }
});
