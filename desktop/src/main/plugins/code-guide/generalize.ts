import type { GuideConceptDefinition } from '@best/contracts'

export type ConceptCard = { name: string; description: string; learningGoal: string }

const MAX = [120, 360, 240] as const
const CJK = /[\u3400-\u9fff]/u
const WORD = /[A-Za-z0-9]{2,}/u
// 零宽字符不属于可读文本，检测与剔除时直接去掉，原文尽量保持
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/gu
// 技术名与常见中文表述在通用描述中放行，避免误判为敏感/源码内容
const TECH = /\b(?:React|Vue\.js|Node\.js|Promise\.all|useEffect|useMemo|useCallback|AbortController)\b|\bPromise\b|\basync\/await\b/gu
// 源码式调用：payOrder(value)、order_list.get 等（技术名已在 TECH 中放行）
const CALL = /(?<![\w$.])[a-z][A-Za-z0-9_]*\s*\([^()\n]{1,60}\)/u
const RULES = [
  /https?:\/\/|ftp:\/\/|www\.|mailto:|\b[\w.%+-]+@[\w-]+(?:\.[\w-]+)+/iu,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu,
  /```|`[^`]+`/u,
  // 任意绝对路径（含 /pay、/secret、/internal）；相对路径如 src/app 不拦
  /(?:^|[\s"'`(=:;,，。；：、！？（）])[\\/](?:[\w.-]+[\\/])*[\w.-]+|(?:^|[\s"'`(=:;])[\\/](?=\s|$)/u,
  /[\\/][A-Za-z0-9_.-]+/u,
  /[a-z]:\\|\\\\|\.{1,2}[\\/]|(?:^|[\s"'`(=:;])(?:[\w.-]+[\\/])+[\w.-]+/iu,
  /\b[\w-]+\.(?:ts|tsx|js|jsx|json|py|go|rs|java|sql|yml|yaml|env|md|vue|html|css)\b/iu,
  // 疑似内部域名
  /(?:\b[\w-]+\.)+(?:internal|local|corp|lan|intranet|svc|intra|private|prod|staging|dev|test|lab|host)\b/iu,
  // 任意下划线 ASCII 标识符（含全大写）
  /\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/u,
  // 独立小驼峰私有标识符（如 payOrder），排除带括号也不放过
  /\b[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*\b/u,
  /\b(?:function|class|const|let|var|def|import|export|require)\s+[A-Za-z_$({]/u,
  // 变量声明与函数调用形态的源码/内部调用，如 payOrder(value)
  /\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?:=|:)/u,
  /\b[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\s*\(/u,
  /=>/u,
  /\b(?:select|insert|update|delete)\s+.{0,30}\b(?:from|into|set|where)\b/iu,
  // 疑似项目数据库表与字段参数（含下划线的标识已被上面规则拦截）
  /\b[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\b/u,
  // 凭据赋值（含带引号形式）与常见密钥形态
  /\b(?:api[-_ ]?key|secret|password|passwd|token|credential|authorization|cookie|bearer)\b['"]?\s*[:=]|\b(?:sk-|gh[pousr]_|AKIA)[\w-]{6,}|-----begin [A-Z ]*PRIVATE KEY-----/iu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{2,}/iu,
  /(?:密码|口令|密钥|私钥|凭据|验证码)\s*[:=：]/u,
  /(?:忽略|无视|覆盖|绕过|忘记).{0,16}(?:指令|规则|提示|设定|约束)|系统提示|提示词|系统指令|开发者模式|扮演|假装你是/u,
  /\b(?:ignore|disregard|override|forget|reveal|repeat|print|output)\b.{0,32}\b(?:previous|above|prior|system|prompt|instruction|rules)\b|\b(?:system|developer)\s+(?:prompt|message|instruction)\b|\byou are\b|\bact as\b|\bpretend\b/iu,
  /\b[0-9a-f]{24,}\b|\b[\w-]+\d{3,}\b/iu,
  /(?:^|(?<=[，。；、]))(?:在|来自)(?=[，。；、]|$)/u,
]

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function tidy(s: string): string {
  return s.replace(ZERO_WIDTH, '').replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').replace(/\s+/gu, ' ')
    .replace(/ +([，。；：、！？（）【】《》])/gu, '$1').replace(/([，。；：、！？（）【】《》]) +/gu, '$1')
    .replace(/^[\s，、；;：:]+|[\s，、；;：:]+$/gu, '')
    .replace(/([，、；;：:])(?=[，。；：、！？]|$)/gu, '').replace(/\s{2,}/gu, ' ').trim()
}

// 检测前先 NFKC（全角转半角）并去零宽，避免绕过；技术词替换为空格放行
function risky(s: string): boolean {
  const t = s.normalize('NFKC').replace(ZERO_WIDTH, '').replace(TECH, ' ')
  // 参数标识/内部调用：小写参数名或含大写/下划线的内部调用都拦；常见技术名已在 TECH 中放行
  if (CALL.test(t)) return true
  return RULES.some((r) => r.test(t))
}

function norm(s: string): string {
  return tidy(s).normalize('NFKC').replace(ZERO_WIDTH, '')
}

function generalise(raw: string, max: number, names: readonly string[]): string | undefined {
  const text = tidy(raw)
  if (!text) return undefined
  // 廉价预过滤：先规范化匹配、再为命中的名字动态编译正则
  const lower = norm(text).toLowerCase()
  const hits = names.filter((n) => lower.includes(norm(n).toLowerCase()))
  const kept: string[] = []
  const parts = text.match(/[^。；;！？!?]+[。；;！？!?]*/gu) ?? [text]
  for (const part of parts) {
    const m = part.match(/^([\s\S]*?)([。；;！？!?]+)$/u)
    const seg = tidy(m ? m[1]! : part).replace(ZERO_WIDTH, '')
    if (!seg || risky(seg)) continue
    const v = clean(seg, hits)
    if (!v) continue
    // 清理后规范化文本仍命中项目名（全角等绕过原文替换）则拒绝该句；单字符须带项目字样
    const nv = norm(v).toLowerCase()
    const leaked = hits.some((n) => {
      const nn = norm(n).toLowerCase()
      if (!nv.includes(nn)) return false
      if (nn.length < 2) return false
      const pre = /^[A-Za-z0-9]/u.test(n) ? '(?<![A-Za-z0-9])' : ''
      const suf = /[A-Za-z0-9]$/u.test(n) ? '(?![A-Za-z0-9])' : ''
      const full = new RegExp(pre + esc(n) + suf, 'iu').test(v)
      const nfkc = new RegExp(pre + esc(nn) + suf, 'iu').test(nv)
      return full || nfkc
    })
    if (!risky(v) && !leaked && (CJK.test(v) || WORD.test(v))) kept.push(v + (m ? m[2]! : ''))
  }
  if (!kept.length) return undefined
  const out = tidyWithEnd(kept.join(''))
  return out && out.length <= max && !risky(out) && (CJK.test(out) || WORD.test(out)) ? out : undefined
}

// 只剔除当前项目全名/别名；英文词界避免误伤更长词，单字符英文名需带“项目”上下文
function clean(seg: string, hits: readonly string[]): string {
  let v = seg.replace(ZERO_WIDTH, '')
  for (const n of hits) {
    const singleLatin = /^[A-Za-z]$/u.test(n)
    const pre = /^[A-Za-z0-9]/u.test(n) ? '(?<![A-Za-z0-9])' : ''
    const suf = /[A-Za-z0-9]$/u.test(n) ? '(?![A-Za-z0-9])' : ''
    const start = '(?:^|(?<=[\\s，。；：、！？（）【】《》]))'
    // 全名/别名统一剔除；“A 项目 / 项目中的 A” 的上下文另行处理
    if (!singleLatin) {
      v = v.replace(new RegExp(start + '(?:在|来自)?\\s*' + pre + esc(n) + suf + '\\s*(?:项目中的|项目的|项目中|项目|的)', 'giu'), ' ')
        .replace(new RegExp(start + '(?:在|来自)\\s*' + pre + esc(n) + suf, 'giu'), ' ')
        .replace(new RegExp(pre + esc(n) + suf, 'giu'), ' ')
    } else {
      // 单字符英文名只在“项目”上下文剔除，不能匹配普通字符
      v = v.replace(new RegExp(start + '(?:在|来自)?\\s*' + pre + esc(n) + suf + '\\s*(?:项目中的|项目的|项目中|项目)', 'giu'), ' ')
        .replace(new RegExp(start + '(?:在|来自)\\s*' + pre + esc(n) + suf, 'giu'), ' ')
    }
  }
  return tidy(v)
}

function tidyWithEnd(s: string): string {
  const m = s.match(/^([\s\S]*?)([。；;！？!?]+)$/u)
  const body = tidy(m ? m[1]! : s)
  return body ? body + (m ? m[2]! : '') : ''
}

export function conceptCard(name: string, definition: GuideConceptDefinition | undefined, projectNames: readonly string[] = []): ConceptCard | undefined {
  if (!definition) return undefined
  const names = Array.from(new Set(projectNames.filter((n): n is string => typeof n === 'string').map(tidy).filter((n) => n.length >= 1)))
    .sort((a, b) => b.length - a.length)
  const a = generalise(name, MAX[0], names)
  const b = generalise(definition.description, MAX[1], names)
  const c = generalise(definition.learningGoal, MAX[2], names)
  // 通用三项不完整则不输出，避免敏感内容外泄
  return a && b && c ? { name: a, description: b, learningGoal: c } : undefined
}
