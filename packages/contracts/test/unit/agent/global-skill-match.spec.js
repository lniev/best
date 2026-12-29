import test from 'node:test';
import assert from 'node:assert/strict';
import { matchGlobalSkills } from '@best/contracts';

let rev = 0;
const make = (id, name, slug, description, extra = {}) => ({
  id,
  revision: `r${++rev}`,
  name,
  slug,
  description,
  sources: ['global'],
  ...extra,
});

const spreadsheets = make(
  's1',
  'Spreadsheets',
  'spreadsheets',
  'Create and edit Excel spreadsheets',
);
const pdf = make('s2', 'PDF 文档', 'pdf', 'Extract text and tables from PDF');
const tickets = make('s3', '工单周报', 'weekly-report', '整理每周工单汇总');
const app = make('s4', 'App', 'app', 'Build and deploy applications');
const writer = make('s5', 'Writer', 'writing', 'Write documentation and prose');
const disabled = make('s6', '隐藏技能', 'hidden', 'Spreadsheets Excel', {
  enabled: false,
});
const noAuto = make('s7', '自动关闭', 'no-auto-trigger', 'spreadsheets 专用', {
  autoTrigger: false,
});
const all = [spreadsheets, pdf, tickets, app, writer, disabled, noAuto];
const ids = (list) => list.map((s) => s.id);

test('explicit $slug and /slug mentions rank first', () => {
  assert.deepEqual(ids(matchGlobalSkills('帮我写个东西 $app', all)), ['s4']);
  assert.deepEqual(ids(matchGlobalSkills('帮我写个东西 /writing', all)), ['s5']);
});

test('natural questions hit the intended skill', () => {
  assert.deepEqual(ids(matchGlobalSkills('帮我把销售数据整理成 Excel 表格', all)), [
    's1',
  ]);
  assert.deepEqual(ids(matchGlobalSkills('请检查这个 PDF 的目录', all)), ['s2']);
  assert.deepEqual(ids(matchGlobalSkills('帮我整理本周工单，生成周报', all)), ['s3']);
});

test('generic words, substrings and env vars do not trigger', () => {
  assert.deepEqual(matchGlobalSkills('build a happy website', all), []);
  assert.deepEqual(matchGlobalSkills('帮我看看这个问题', all), []);
  assert.deepEqual(matchGlobalSkills('please help me with my code', all), []);
  assert.deepEqual(matchGlobalSkills('$HOME is broken', all), []);
  assert.deepEqual(matchGlobalSkills('$HOME', [make('home', 'Home', 'home', '')]), []);
  assert.deepEqual(matchGlobalSkills('', all), []);
  assert.deepEqual(matchGlobalSkills('请读取文档', all), []);
  assert.deepEqual(matchGlobalSkills('请使用技能', all), []);
  const inspect = make(
    'inspect',
    '项目检查',
    'inspect',
    '帮我看一下这个代码问题，然后给我建议',
  );
  assert.deepEqual(ids(matchGlobalSkills('帮我看一下这个问题', [inspect])), []);
});

test('$app beats name and description match', () => {
  assert.deepEqual(ids(matchGlobalSkills('我的 app 需要 $app 帮我 Excel', all)), [
    's4',
    's1',
  ]);
  assert.deepEqual(ids(matchGlobalSkills('$apple 帮我 Excel', [app, spreadsheets])), [
    's1',
  ]);
});

test('explicit mention does not leak to same-prefix slugs', () => {
  const a = make('m1', 'generic-113', 'generic-113', '');
  const b = make('m2', 'generic-114', 'generic-114', '');
  assert.deepEqual(ids(matchGlobalSkills('$generic-113', [a, b])), ['m1']);
  assert.deepEqual(ids(matchGlobalSkills('/generic-114', [a, b])), ['m2']);
});

test('description alone matches Excel', () => {
  assert.deepEqual(ids(matchGlobalSkills('请帮我处理一下这个 Excel', [spreadsheets])), [
    's1',
  ]);
});

test('adjacent Han bigrams match 工单周报', () => {
  assert.deepEqual(ids(matchGlobalSkills('请帮我写工单周报', [tickets])), ['s3']);
});

test('disabled skills are skipped, autoTrigger=false still matches', () => {
  assert.equal(ids(matchGlobalSkills('spreadsheets 处理', all)).includes('s6'), false);
  assert.equal(
    ids(matchGlobalSkills('spreadsheets 统计', [spreadsheets, noAuto])).includes('s7'),
    true,
  );
});

test('stable order on ties, dedupe by id, at most 3 results', () => {
  const ties = ['a', 'b', 'c', 'd'].map((x) => make(x, `技能${x}`, `skill-${x}`, ''));
  const prompt = '我需要处理 skill-a skill-b skill-c skill-d';
  assert.deepEqual(ids(matchGlobalSkills(prompt, ties)), ['a', 'b', 'c']);
  const dup = { ...ties[0] };
  assert.deepEqual(ids(matchGlobalSkills('$skill-a 看看', [ties[0], dup])), ['a']);
});
