import { describe, expect, it } from 'vitest'
import type { CodeGuide } from '@best/contracts'
import { analyzeDatabase } from '../../../../../src/main/plugins/code-guide/database'

type Steps = CodeGuide['steps']
type Reads = ReadonlyMap<string, { text: string }>

const signal = () => new AbortController().signal

const file = (path: string, code: string, startLine = 1): Steps[number]['files'][number] => ({
  path,
  startLine,
  code,
  notes: [{ line: startLine, title: '说明', body: '说明' }],
})

const step = (files: Steps[number]['files'], title = '步骤'): Steps[number] => ({
  title,
  summary: '说明',
  files,
})

const mapOf = (entries: Record<string, string>): Reads =>
  new Map(Object.entries(entries).map(([path, text]) => [path, { text }]))

describe('analyzeDatabase', () => {
  it('解析 Prisma 模型、@id @map @@map @relation 与 @@id 复合键，并跳过反向模型数组', async () => {
    const schema = [
      'model User {',
      '  id    Int    @id @map("user_id")',
      '  email String',
      '  posts Post[]',
      '  @@map("users")',
      '}',
      '',
      'model Post {',
      '  authorId Int',
      '  slug     String',
      '  author   User   @relation(fields: [authorId], references: [id])',
      '  @@id([authorId, slug])',
      '  @@map("posts")',
      '}',
    ].join('\n')
    const result = await analyzeDatabase(
      [step([file('prisma/schema.prisma', schema)])],
      mapOf({ 'prisma/schema.prisma': schema }),
      signal(),
    )
    expect(result.entities).toEqual([
      {
        name: 'users',
        step: 1,
        file: 1,
        line: 1,
        fields: [
          { name: 'user_id', type: 'Int', primary: true },
          { name: 'email', type: 'String' },
        ],
      },
      {
        name: 'posts',
        step: 1,
        file: 1,
        line: 8,
        fields: [
          {
            name: 'authorId',
            type: 'Int',
            primary: true,
            ref: { table: 'users', field: 'user_id' },
          },
          { name: 'slug', type: 'String', primary: true },
        ],
      },
    ])
    expect(result).not.toHaveProperty('dbIssues')
  })

  it('解析 Postgres 行级/表级 PK FK 与 ALTER TABLE 外键，忽略 insert 和默认值', async () => {
    const sql = [
      'CREATE TABLE users (',
      '  id INT PRIMARY KEY,',
      "  name VARCHAR(80) NOT NULL DEFAULT 'anon'",
      ');',
      'CREATE TABLE posts (',
      '  user_id INT REFERENCES users (id),',
      '  slug TEXT,',
      '  PRIMARY KEY (user_id, slug)',
      ');',
      'CREATE TABLE comments (',
      '  id BIGSERIAL PRIMARY KEY,',
      '  post_id INT,',
      '  post_slug TEXT,',
      '  FOREIGN KEY (post_id, post_slug) REFERENCES posts (user_id, slug)',
      ');',
      'CREATE TABLE tags (',
      '  id INT PRIMARY KEY,',
      '  comment_id INT',
      ');',
      'ALTER TABLE ONLY tags ADD CONSTRAINT tags_comment_fk FOREIGN KEY (comment_id) REFERENCES comments(id);',
      "INSERT INTO users (id, name) VALUES (1, 'secret');",
    ].join('\n')
    const result = await analyzeDatabase(
      [step([file('db/migration.sql', sql)])],
      mapOf({ 'db/migration.sql': sql }),
      signal(),
    )
    expect(result.entities.map((e) => [e.name, e.line])).toEqual([
      ['users', 1],
      ['posts', 5],
      ['comments', 10],
      ['tags', 16],
    ])
    const byName = Object.fromEntries(result.entities.map((e) => [e.name, e]))
    expect(byName.users!.fields).toEqual([
      { name: 'id', type: 'int', primary: true },
      { name: 'name', type: 'varchar(80)' },
    ])
    expect(byName.posts!.fields).toEqual([
      { name: 'user_id', type: 'int', primary: true, ref: { table: 'users', field: 'id' } },
      { name: 'slug', type: 'text', primary: true },
    ])
    expect(byName.comments!.fields.find((f) => f.name === 'post_id')).toEqual({
      name: 'post_id',
      type: 'int',
      ref: { table: 'posts', field: 'user_id' },
    })
    expect(byName.comments!.fields.find((f) => f.name === 'post_slug')).toEqual({
      name: 'post_slug',
      type: 'text',
      ref: { table: 'posts', field: 'slug' },
    })
    expect(byName.tags!.fields.find((f) => f.name === 'comment_id')).toEqual({
      name: 'comment_id',
      type: 'int',
      ref: { table: 'comments', field: 'id' },
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('anon')
    expect(serialized).not.toContain('secret')
  })

  it('读取完整文本，多个快照的同一路径择覆盖模型声明行的片段并保留 step 与 file', async () => {
    const full = ['// h1', '// h2', '// h3', 'model Account {', '  id Int @id', '  name String', '}'].join('\n')
    const result = await analyzeDatabase(
      [
        step([file('prisma/schema.prisma', '// h1')]),
        step(
          [file('README.md', '# doc'), file('prisma/schema.prisma', 'model Account {\n  id Int @id', 4)],
          '模型',
        ),
      ],
      mapOf({ 'prisma/schema.prisma': full }),
      signal(),
    )
    expect(result.entities).toEqual([
      {
        name: 'Account',
        step: 2,
        file: 2,
        line: 4,
        fields: [
          { name: 'id', type: 'Int', primary: true },
          { name: 'name', type: 'String' },
        ],
      },
    ])
    expect(result.dbIssues).toBeUndefined()
  })

  it('错误 SQL/Prisma 返回通用提示且不泄露异常或机密，不影响另一份有效 SQL', async () => {
    const badSql = 'CREATE TABLE ( BROKEN SECRET_TOKEN_123'
    const badPrisma = 'model Bad {\n  id Int @id\n  password String @db.SECRET_456'
    const good = 'CREATE TABLE widgets (id INT PRIMARY KEY);'
    const result = await analyzeDatabase(
      [step([file('db/bad.sql', badSql), file('prisma/bad.prisma', badPrisma), file('db/ok.sql', good)])],
      mapOf({ 'db/bad.sql': badSql, 'prisma/bad.prisma': badPrisma, 'db/ok.sql': good }),
      signal(),
    )
    expect(result.entities.map((e) => e.name)).toEqual(['widgets'])
    expect(result.dbIssues).toContain('部分数据库文件解析失败，请重新提供其 schema。')
    expect(result.dbIssues!.join('\n')).not.toMatch(/SECRET|BROKEN|@db\.|Syntax|Error/)
  })

  it('无 .sql/.prisma 文件、未授权 reads 路径与取消中止的处理', async () => {
    const sql = 'CREATE TABLE users (id INT PRIMARY KEY);'
    expect(
      await analyzeDatabase(
        [step([file('src/index.ts', 'const a = 1')])],
        mapOf({ 'src/index.ts': 'const a = 1' }),
        signal(),
      ),
    ).toEqual({ entities: [] })
    expect(await analyzeDatabase([step([file('db/migration.sql', sql)])], new Map(), signal())).toEqual({
      entities: [],
    })
    const controller = new AbortController()
    controller.abort()
    await expect(
      analyzeDatabase(
        [step([file('db/migration.sql', sql)])],
        mapOf({ 'db/migration.sql': sql }),
        controller.signal,
      ),
    ).rejects.toThrow()
  })

  it('限制 16 张表 24 列，优先保留主键字段与快照包含的表', async () => {
    const columns = Array.from({ length: 24 }, (_, i) => `  c${i + 1} INT`).join(',\n')
    const table = (i: number) => `CREATE TABLE t${i} (\n${columns},\n  pk INT PRIMARY KEY\n);`
    const tableLines = 24 + 3
    const blocks = Array.from({ length: 17 }, (_, i) => table(i + 1))
    const schema = blocks.join('\n')
    const t17Start = 1 + 16 * tableLines
    const result = await analyzeDatabase(
      [step([file('db/many.sql', blocks.slice(0, 16).join('\n'), 1)])],
      mapOf({ 'db/many.sql': schema }),
      signal(),
    )
    expect(result.entities).toHaveLength(16)
    expect(result.entities.map((e) => e.name)).toEqual(Array.from({ length: 16 }, (_, i) => `t${i + 1}`))
    const first = result.entities[0]!
    expect(first.fields).toHaveLength(24)
    expect(first.fields[23]).toEqual({ name: 'pk', type: 'int', primary: true })
    const issues = result.dbIssues ?? []
    expect(issues.some((i) => /16/.test(i))).toBe(true)
    expect(issues.some((i) => /24/.test(i))).toBe(true)

    const snapshot17 = await analyzeDatabase(
      [step([file('db/many.sql', blocks[16]!, t17Start)])],
      mapOf({ 'db/many.sql': schema }),
      signal(),
    )
    expect(snapshot17.entities).toHaveLength(16)
    expect(snapshot17.entities[0]).toMatchObject({ name: 't17', line: t17Start })
    expect(snapshot17.entities[0]!.fields).toHaveLength(24)

    const outOfSnapshot = await analyzeDatabase(
      [step([file('db/many.sql', blocks[0]!, 1)])],
      mapOf({ 'db/many.sql': schema }),
      signal(),
    )
    expect(outOfSnapshot.dbIssues?.some((i) => i.includes('片段之外'))).toBe(true)
  })

  it('Prisma 多字段关联：@@schema 与 @@map/@map 下复合外键逐列指向跨 schema 目标', async () => {
    const schema = [
      'model SalesOrder {',
      '  region String @map("region_code")',
      '  orderId Int @map("order_id")',
      '  items SalesItem[]',
      '  @@id([region, orderId])',
      '  @@schema("sales")',
      '  @@map("orders")',
      '}',
      'model SalesItem {',
      '  lineId Int @id',
      '  region String @map("region_code")',
      '  orderId Int @map("order_id")',
      '  order SalesOrder @relation(fields: [region, orderId], references: [region, orderId])',
      '  @@schema("inventory")',
      '  @@map("order_items")',
      '}',
    ].join('\n')
    const result = await analyzeDatabase(
      [step([file('prisma/schema.prisma', schema)])],
      mapOf({ 'prisma/schema.prisma': schema }),
      signal(),
    )
    const items = result.entities.find((e) => e.name === 'inventory.order_items')!
    expect(items.fields.filter((f) => f.ref).map((f) => [f.name, f.ref])).toEqual([
      ['region_code', { table: 'sales.orders', field: 'region_code' }],
      ['order_id', { table: 'sales.orders', field: 'order_id' }],
    ])
  })

  it('多文件：拒绝超 128KiB，仅 DML 的 SQL 不泄露机密，不解析未出现在 steps 或 reads 的表', async () => {
    const big = `-- ${'x'.repeat(128 * 1024)}\nCREATE TABLE big (id INT PRIMARY KEY);`
    const dml = "INSERT INTO secrets (id, token) VALUES (1, 'TOPSECRET_DML_789');"
    const extra = 'CREATE TABLE only_steps (id INT PRIMARY KEY);'
    const result = await analyzeDatabase(
      [step([file('db/big.sql', big.slice(0, 200)), file('db/dml.sql', dml), file('db/extra.sql', extra)])],
      mapOf({
        'db/big.sql': big,
        'db/dml.sql': dml,
        'db/only_reads.sql': 'CREATE TABLE only_reads (id INT PRIMARY KEY);',
      }),
      signal(),
    )
    expect(result.entities).toEqual([])
    const issues = result.dbIssues ?? []
    expect(issues.some((i) => i.includes('过长'))).toBe(true)
    expect(issues.some((i) => i.includes('CREATE TABLE'))).toBe(true)
    expect(JSON.stringify(result)).not.toContain('TOPSECRET_DML_789')
    expect(JSON.stringify(result)).not.toMatch(/only_reads|only_steps/)
  })
})
