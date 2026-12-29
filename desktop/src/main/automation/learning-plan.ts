import type { GuideTopic } from '@best/contracts'
import { conceptCard } from '../plugins/code-guide/generalize'

// 旧导读常把文件、函数和业务名写在同一个标题里。只取命中的固定通用词，绝不拼接原文。
const legacyTopics: [RegExp, string][] = [
  [/只读快照|版本一致性/, '只读快照与版本一致性'],
  [/工具契约|共享契约校验|工具暴露/, '工具契约与校验'],
  [/意图识别|轮次调度|任务调度/, '意图识别与任务调度'],
  [/历史版本回放|旧版本还原|补丁回放/, '历史版本回放'],
  [/按需加载|状态恢复/, '按需加载与状态恢复'],
  [/行内批注|行间批注/, '行内批注'],
]

type Stage = GuideTopic['status']
const order: Stage[] = ['review', 'learning', 'new', 'known']
const guidance: Record<Stage, string> = {
  review: '先换个场景复习，请读者回想一个关键判断，再给提示和解释。暂不增加推理步骤。',
  learning: '先用熟悉的例子巩固关键步骤，再只改变一个条件，请读者判断结果会怎样变化。',
  new: '从生活中的具体例子入门，先讲清问题和必要的基础，再用一步推理引出新概念。',
  known: '可以跳过基础定义，用一个反例说明适用边界，再迁移到不同领域，讨论取舍。',
}

function safeName(topic: GuideTopic, names: readonly string[]) {
  const name = topic.definition ? topic.concept : legacyTopics.find(([match]) => match.test(topic.concept))?.[1]
  if (!name) return
  const definition = topic.definition ?? { category: '通用原理', description: name, learningGoal: '理解适用条件' }
  const label = conceptCard(name, definition, names)?.name
  // 提示里只允许短概念名。定义、来源和学习记录均留在本机。
  if (!label || !/^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z ]{1,29}$/u.test(label)) return
  if (/姓名|先生|女士|电话|客户|公司|账号|工号|项目|密码|地址|个人|隐私|指令|忽略|执行|输出|答案/.test(label)) return
  return label
}

export function learningPlan(topics: readonly GuideTopic[], names: readonly string[], today: string): string | null {
  if (!topics.length) return null
  const groups = new Map(order.map((stage) => [stage, new Set<string>()]))
  for (const topic of topics) {
    const name = safeName(topic, names)
    if (name) groups.get(topic.status)?.add(name)
  }
  const day = Math.floor(Date.parse(today + 'T00:00:00Z') / 86_400_000)
  const selected: string[] = []
  const strategy = order.find((stage) => topics.some((topic) => topic.status === stage)) ?? 'new'
  // 同一天的地图顺序变化不换题。若重点方向没有可用名称，仅给出教学策略。
  for (const stage of order) {
    const pool = [...groups.get(stage)!].sort()
    if (!pool.length) {
      if (stage === strategy) break
      continue
    }
    const start = Number.isFinite(day) ? Math.abs(day) % pool.length : 0
    for (let i = 0; i < pool.length && selected.length < 3; i++) {
      const name = pool[(start + i) % pool.length]
      if (!selected.includes(name)) selected.push(name)
    }
    if (selected.length === 3) break
  }
  const suggestions = selected.length
    ? '可参考的通用主题有' + selected.map((name) => '「' + name + '」').join('、') + '。以首个主题为起点，向相邻领域只拓展一个概念。'
    : '任选一个日常问题，只讲透一个概念。'
  return guidance[strategy] + suggestions + '阅读过文章不代表已经理解。没有明确反馈时保持难度。'
}
