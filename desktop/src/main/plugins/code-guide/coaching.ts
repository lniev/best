import type { GuideOverview, GuideTopic } from '@best/contracts'
import { prerequisitePlan } from '../../../shared/prerequisites'
import { conceptKey, isMastered } from './knowledge'

type Depth = GuideOverview['settings']['depth']

const maxTerms = 4

// 代码围栏与引用行不算用户请求
function visibleLines(prompt: string): string[] {
  const lines = prompt.normalize('NFKC').replace(/\r\n?/g, '\n').split('\n')
  const visible: string[] = []
  let inFence = false
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence || /^\s*>/.test(line)) continue
    visible.push(line)
  }
  return visible
}

// 用户明确不想改代码、或只想听讲解
const refusal =
  /(?:不要|不用|别|勿|请勿|不需要|无需|禁止|不准|先别|暂不)[^\n]{0,6}?(?:修改|改动|改代码|改文件|写代码|写文件|编辑|实现|开发|优化|修复|新增|添加)|(?:只|仅)(?:讲|解释|说明|口述|分析|看看|看一下|看下)|听我讲|给我讲解|反向讲解|反向教学|只读|别动代码|不要动手/iu

// 纯工具 / 非代码改动请求
const toolOnly =
  /(?:浏览器|网页|打开页面|打开网址|点击|截图|访问\s*https?:\/\/|(?:搜|检索|搜索)一下|联网搜索|天气|翻译|写一首诗|做个总结|风险评估|联系人|日程|整理文档|记住|提醒)/iu

// 以疑问句为主：问怎么实现、为什么、行不行
const questionOnly =
  /^(?:看下|看一下|看看|了解|分析|梳理|讲解|解释|说明|画出|生成|调研|查询|有没有)|(?:怎么|如何|为什么|为何)(?:实现|写|做|工作|用)|(?:可以吗|行吗|吗)[?？]?$/u

// 明确的开发动作，需带开发目标（函数/功能/文件等），避免“优化一下体验”误判
const zhTarget =
  /(?:新增|添加|增加|实现|开发|编写|写一个|写个|创建|重构|改造|修复|优化|修改|改动|更新|删除|移除|替换|改掉|封装|导出)[^\n]{0,48}?(?:函数|方法|类|模块|组件|接口|功能|代码|文件|逻辑|页面|字段|类型|导出|测试|路由|插件|服务|中间件|校验|配置|[\w./-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|css|scss|vue|svelte|sql|prisma|py|go|rs|java|kt|swift|rb|php|sh|toml|ini|env))/u

const enDev =
  /\b(?:add|implement|develop|build|create|write|refactor|fix|update|modify|change|edit|remove|delete|rename|extract|optimize|optimise|replace|migrate|upgrade|export|expose|wire|integrate|append|insert)\b[^\n]{0,60}?(?:\b(?:function|method|class|module|component|feature|endpoint|route|handler|file|code|logic|type|interface|test|export|plugin|service|middleware|page|field|config|validation|api)\b|[\w./-]+\.(?:[cm]?[jt]sx?|json|ya?ml|md|css|scss|vue|svelte|sql|prisma|py|go|rs|java|kt|swift|rb|php|sh|toml|ini|env)\b)/iu

export function mayRequestGuide(prompt: string): boolean {
  const text = visibleLines(prompt).join('\n').trim()
  if (text === '' || /(?:^|\s)\/guide(?:\s|$)/i.test(text)) return false
  if (refusal.test(text) || toolOnly.test(text)) return false
  // 问句优先：明确的疑问句不当作开发请求
  if (questionOnly.test(text) || /(?:\?|？)\s*$/u.test(text)) return false
  // 模糊体验类请求不算开发
  if (/(?:优化|改善|提升|改进)[^\n]{0,12}?体验/u.test(text)) return false
  if (zhTarget.test(text) || enDev.test(text)) return true
  return !questionOnly.test(text) && /(?:新增|添加|实现|开发|编写|重构|改造|修复|优化|修改|删除|移除|替换|封装)/u.test(text)
}

type Level = 'low' | 'mid' | 'high'

function levelOf(status: GuideTopic['status']): Level {
  if (status === 'new' || status === 'review') return 'low'
  if (status === 'learning') return 'mid'
  return 'high'
}

// 冲突时照顾薄弱：有未接触/需复习就按薄弱，不被“已掌握”掩盖
function aggregateLevel(topics: readonly GuideTopic[]): Level | undefined {
  if (topics.length === 0) return undefined
  const levels = topics.map((topic) => levelOf(topic.status))
  if (levels.includes('low')) return 'low'
  if (levels.includes('mid')) return 'mid'
  return 'high'
}

function searchablePath(path: string): string {
  return path.trim().toLowerCase().replace(/\\/g, '/')
}

function isWordChar(char: string | undefined): boolean {
  return char !== undefined && /[a-z0-9_]/i.test(char)
}

// 朴素字符串匹配（不构造正则解释用户数据）；ASCII 词按词边界判断
function findTerm(text: string, lowerText: string, term: string): number {
  const lower = term.toLowerCase()
  if (lower === '') return -1
  const ascii = /^[a-z0-9_/.-]+$/i.test(lower)
  let from = 0
  while (from <= lowerText.length - lower.length) {
    const index = lowerText.indexOf(lower, from)
    if (index < 0) return -1
    const before = text[index - 1]
    const after = text[index + lower.length]
    if (!ascii || (!isWordChar(before) && !isWordChar(after))) return index
    from = index + 1
  }
  return -1
}

function containsTerm(text: string, lowerText: string, term: string): boolean {
  return findTerm(text, lowerText, term) >= 0
}

// 保留短词/路径在用户问题中的原始写法（不改大小写、不引入历史内容）
function originalTerm(raw: string, term: string): string | undefined {
  const index = findTerm(raw, raw.toLowerCase(), term)
  if (index < 0) return undefined
  const cleaned = raw.slice(index, index + term.length).trim()
  if (cleaned === '' || cleaned.length > 80) return undefined
  if (/[\r\n<>{}`"\\]/.test(cleaned)) return undefined
  return cleaned
}

type Related = {
  conceptTopics: GuideTopic[]
  pathTopics: GuideTopic[]
  promptTerms: string[]
  matched: boolean
}

type PrerequisitePolicy = 'basics' | 'standard' | 'advanced'

const prerequisiteNote: Record<PrerequisitePolicy, string> = {
  basics: '先用具体例子补齐前置基础，再讲当前主题，不罗列前置名称，不输出历史、路径、标识或用户资料。',
  standard: '前置只作简短过渡，按标准深度讲当前主题，不罗列前置名称，不输出历史、路径、标识或用户资料。',
  advanced: '前置已熟悉，跳过相应基础铺垫，聚焦当前主题的机制与取舍，不罗列前置名称，不输出历史、路径、标识或用户资料。',
}

/** 主题的命中名称：概念名、来源名与定义别名（按概念键去重）。 */
function topicNames(topic: GuideTopic): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  const add = (value: string | undefined): void => {
    const text = value?.trim() ?? ''
    const key = conceptKey(text)
    if (key === '' || seen.has(key)) return
    seen.add(key)
    names.push(text)
  }
  add(topic.concept)
  for (const source of topic.sources ?? []) add(source.name)
  for (const alias of topic.definition?.aliases ?? []) add(alias)
  return names
}

// 按用户问题本身匹配到的话题（用于等级判定）；同词/同路径冲突时弱项优先
function relatedTopics(
  overview: GuideOverview,
  prompt: string,
  currentProjectId?: string,
): Related {
  const raw = visibleLines(prompt).join('\n').trim()
  if (raw === '') return { conceptTopics: [], pathTopics: [], promptTerms: [], matched: false }
  const text = raw
  const lowerText = raw.toLowerCase()
  const conceptGroups = new Map<string, GuideTopic[]>()
  const pathGroups = new Map<string, GuideTopic[]>()
  for (const topic of overview.topics) {
    if (currentProjectId !== undefined && topic.projectId !== currentProjectId) continue
    for (const name of topicNames(topic)) {
      const key = conceptKey(name)
      if (name !== '' && containsTerm(text, lowerText, name)) {
        const list = conceptGroups.get(key) ?? []
        list.push(topic)
        conceptGroups.set(key, list)
      }
    }
    const path = searchablePath(topic.path)
    const base = path.split('/').pop() ?? ''
    const key = base !== '' ? base : path
    if (key !== '' && containsTerm(text, lowerText, key)) {
      const list = pathGroups.get(key) ?? []
      list.push(topic)
      pathGroups.set(key, list)
    }
  }
  // 每个词/路径保留冲突时最弱的代表（不早退覆盖）
  const pickWeakest = (list: GuideTopic[]): GuideTopic[] => {
    const level = aggregateLevel(list)
    const chosen = list.find((topic) => levelOf(topic.status) === level)
    return chosen ? [chosen] : []
  }
  const conceptTopics: GuideTopic[] = []
  for (const list of conceptGroups.values()) conceptTopics.push(...pickWeakest(list))
  const pathTopics: GuideTopic[] = []
  for (const list of pathGroups.values()) pathTopics.push(...pickWeakest(list))

  // 仅有词/路径同时出现在用户问题中时才回传提示（不让路径带出隐私概念）
  const promptTerms: string[] = []
  const seen = new Set<string>()
  let matched = conceptTopics.length > 0
  for (const topic of [...conceptTopics, ...pathTopics]) {
    const names = topicNames(topic)
    if (names.some((name) => containsTerm(text, lowerText, name))) matched = true
    const pathKey = (() => {
      const p = searchablePath(topic.path)
      return p.split('/').pop() || p
    })()
    for (const candidate of [...names, topic.path.trim(), pathKey]) {
      if (promptTerms.length >= maxTerms) break
      if (candidate === '') continue
      const lower = candidate.toLowerCase()
      if (seen.has(lower)) continue
      if (!containsTerm(text, lowerText, lower)) continue
      const original = originalTerm(raw, candidate)
      if (original === undefined) continue
      seen.add(lower)
      promptTerms.push(original)
      if (promptTerms.length >= maxTerms) break
    }
  }

  // 概念与路径去重后各自独立限制，避免覆盖
  const concepts: GuideTopic[] = []
  const paths: GuideTopic[] = []
  const seenConcepts = new Set<string>()
  const seenPaths = new Set<string>()
  for (const topic of conceptTopics) {
    const key = topic.concept.trim().toLowerCase()
    if (key !== '' && concepts.length < maxTerms && !seenConcepts.has(key)) {
      seenConcepts.add(key)
      concepts.push(topic)
    }
  }
  for (const topic of pathTopics) {
    const path = searchablePath(topic.path)
    const key = path.split('/').pop() || path
    if (key !== '' && paths.length < maxTerms && !seenPaths.has(key)) {
      seenPaths.add(key)
      paths.push(topic)
    }
  }
  return { conceptTopics: concepts, pathTopics: paths, promptTerms, matched }
}

type Mode = 'basics' | 'standard' | 'advanced' | 'gaps' | 'ready'

const modeText: Record<Mode, string> = {
  basics: '未接触或需复习：先用一句话生活场景讲清是什么，先讲基础，再补标准步骤，给最小例子，不假设已懂机制或术语。',
  standard: '过渡期：按标准深度说明机制和关键边界，保留名称与术语，不展开全部推导也不只讲结论。',
  advanced: '熟悉：聚焦机制、边界条件和取舍，不铺垫基础概念，用一两句点明适用前提与代价。',
  gaps: '先补前置：本主题尚有关键前置未掌握，先用具体生活例子补齐前置基础，再讲当前主题的机制，不罗列前置名称，不输出历史、路径、标识或用户资料。',
  ready: '前置已满足：本主题相关前置已掌握，跳过基础铺垫，直接讲新内容的机制与取舍，不罗列前置名称，不输出历史、路径、标识或用户资料。',
}

// adaptive：无相关概念默认从基础讲；手动 intro/deep 覆盖任何自动等级
function pickMode(depth: Depth, level: Level | undefined): Mode {
  if (depth === 'intro') return 'basics'
  if (depth === 'standard') return 'standard'
  if (depth === 'deep') return 'advanced'
  if (level === undefined) return 'basics'
  if (level === 'low') return 'basics'
  if (level === 'mid') return 'standard'
  return 'advanced'
}

const teachingPrefix =
  /^(?:\/guide\s+|带我学|请(?:帮我)?(?:讲解|解释|说明)|讲解|解释|说明|讲讲|我想学|教我|代码导读|带我看)/iu

// 仅 adaptive 自动深度：提取单个明确短教学主题；失败返回 undefined
function explicitTopic(prompt: string): string | undefined {
  const lines = visibleLines(prompt)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length !== 1) return undefined
  const input = lines[0]
  let text: string
  const command = /^\/guide\s+/i.exec(input)
  if (command) {
    text = input.slice(command[0].length)
  } else if (teachingPrefix.test(input)) {
    text = input
  } else {
    return undefined
  }
  const prefix = teachingPrefix.exec(text)
  let hasTeachingPrefix = false
  if (prefix) {
    text = text.slice(prefix[0].length)
    hasTeachingPrefix = true
  }
  // 带明确教学前缀时，取开头到第一个中文/英文句号、逗号或问号前的完整短主题；英文点号不当作句子结束
  if (hasTeachingPrefix) {
    const cleaned = text.replace(/^[\s:：]+/u, '')
    const cut = cleaned.search(/[。，,？?]/u)
    if (cut >= 0) text = cleaned.slice(0, cut)
  }
  text = text
    .replace(/^[\s:：]+/u, '')
    .replace(/[\s?？]+$/u, '')
    .trim()
  if (text.length < 2 || text.length > 48) return undefined
  // 仅中文、英文/数字、C++、空格与短横线组成；不接受点、斜杠、URL、行号等
  if (!/^[\p{Script=Han}A-Za-z0-9+#\s-]+$/u.test(text)) return undefined
  if (/\s\d+(?:\s|$)/.test(text) || /^\d/.test(text)) return undefined
  // 拒绝 UUID 样式
  if (/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i.test(text)) return undefined
  // 拒绝“第12行/第3章/行号”等数字位置
  if (/行号|第\s*\d+\s*(?:行|章)/u.test(text)) return undefined
  return text
}

export function teachingHint(
  overview: GuideOverview,
  prompt: string,
  currentProjectId?: string,
): string {
  const related = relatedTopics(overview, prompt, currentProjectId)
  const targets = [...related.conceptTopics, ...related.pathTopics]
  const level = aggregateLevel(targets)
  const depth = overview.settings.depth
  let effectiveLevel = level
  if (depth === 'adaptive' && level === undefined) {
    // 仅显式教学主题查个人全局掌握（跨项目已掌握）；不查其它主题
    const explicit = explicitTopic(prompt)
    const named = explicit !== undefined && isMastered(overview, explicit)
    if (named) effectiveLevel = 'high'
  }
  let mode = pickMode(depth, effectiveLevel)
  let prerequisiteLine = ''
  if (depth === 'adaptive' && related.matched && targets.length > 0) {
    const plan = prerequisitePlan(overview, targets)
    if (plan.gaps.length > 0) {
      // 无论自动等级如何，有前置缺口都先具体例子补前置再讲机制
      mode = 'gaps'
      prerequisiteLine = '\n' + prerequisiteNote.basics
    } else if (plan.known.length > 0) {
      // 全部前置已掌握：跳过基础，直讲新内容
      mode = 'ready'
      prerequisiteLine = '\n' + prerequisiteNote.advanced
    }
  }
  const adaptiveNote =
    depth === 'adaptive' && effectiveLevel === undefined && mode === 'basics' ? '本次先从基础讲，再补标准步骤。' : ''
  const termsLine =
    related.promptTerms.length > 0 ? '\n本次问题涉及：' + related.promptTerms.join('、') + '。' : ''
  return (
    '\n\n[Best 教学提示] ' + modeText[mode] + adaptiveNote + termsLine + prerequisiteLine +
    '\n只给策略和当前问题本身有的短词，不输出新知识点名称或明细、完整历史、标识、用户资料或学习作答。' +
    '生成 lesson 时补充可选的 basics 和 advanced 两个字段（各 48 到 150 字内：basics 用生活案例与适用边界，advanced 强调代价与权衡）。' +
    '当用户主动选择基础时不要给出过难推导；进阶时强调权衡。' +
    '若设问，只需口述预测、推理与验证依据，不要求手写代码。'
  )
}

export function developerHint(overview: GuideOverview, serverName: string): string {
  if (overview.settings.auto === 'off') return ''
  const tool = serverName.trim()
  if (tool === '') return ''
  const newFirst =
    overview.settings.auto === 'new' ? '本轮优先讲新概念，已掌握的可省略。' : ''
  return (
    '\n\n[Best 开发后导读] 用户已启用开发后自动导读。当且仅当你确实完成代码修改和必要验证后，在最终回复前调用一次 mcp__' + tool + '__code_guide 提交简短导读。' + newFirst +
    '本轮没有任何真实代码变更时不要调用；' +
    '用户只询问原理、要求讲解/反向教学或只想看看/了解实现（不要求改代码）时，不要调用；' +
    '不得新增任务，不得为此额外修改文件。' +
    '极简格式：{"title":"标题","steps":[{"title":"步骤","summary":"这段改动做了什么、为什么这样改、有何影响","files":[{"path":"src/x.ts","fromLine":1,"toLine":3,"notes":[{"line":2,"title":"批注标题","body":"批注内容"}]}],"lesson":{"concept":"概念","explanation":"用大白话讲清一个不熟悉的核心技术"}}]}。' +
    'line 与 fromLine/toLine 必须是实际新文件的绝对行号（1-based 闭区间）：line 指向该行代码，fromLine/toLine 覆盖该段改动；' +
    '只提交本轮变更过的文件，不编造未改动文件或旧版。' +
    '建议 lesson 说明一个不熟悉的核心技术，讲清这个概念是什么、为什么这样改、以及日常影响，不要复制整段源码。' +
    '每步需提供 definition（通用 description、learningGoal、category、aliases，可选 prerequisites 等），通用描述与学习目标不含项目细节。' +
    'lesson.concept 与 definition 各字段须用跨项目适用的通用概念、机制或可迁移目标，不含项目名、组织名、具体业务数据、路径、函数、私有接口、代码、标识、URL 等；具体案例只写在讲解或批注中。' +
    '导读只简述本轮改动的关键点、原因、影响与风险，不做完整历史回顾；不要泄露历史知识、内部标识、项目名或其他无关个人信息。' +
    '讲解失败不得重试、不得打断或改变开发结果，也不得为此额外修改代码；' +
    '用户不要求手写，只需口述预测、推理与验证依据。不要追加无关个人信息。'
  )
}
