import type { CodeGuideInput, GuideOverview } from '@best/contracts'
import { javascriptLanguage, jsxLanguage, tsxLanguage, typescriptLanguage } from '@codemirror/lang-javascript'
import type { Evidence } from './automatic-evidence'

type Step = CodeGuideInput['steps'][number]
type Note = Step['files'][number]['notes'][number]
type Depth = GuideOverview['settings']['depth']
type Parser = typeof typescriptLanguage.parser
type Node = ReturnType<Parser['parse']>['topNode']
type Kind = 'branch' | 'error' | 'return' | 'await' | 'filter' | 'map' | 'reduce' | 'state' | 'init' | 'type' | 'call'
type Fact = { line: number; title: string; action: string; detail: string; check: string; example: string; concept: string; score: number; kind: Kind }

const MAX_SPAN = 48, MAX_BYTES = 128 * 1024, MAX_LINE = 240, MAX_FACTS = 120
const PARSERS: Record<string, Parser> = { '.js': javascriptLanguage.parser, '.mjs': javascriptLanguage.parser, '.cjs': javascriptLanguage.parser, '.jsx': jsxLanguage.parser, '.ts': typescriptLanguage.parser, '.mts': typescriptLanguage.parser, '.cts': typescriptLanguage.parser, '.tsx': tsxLanguage.parser }
const IDENT = /^[A-Za-z_$][\w$]{0,59}$/
const KEYWORDS = new Set('if for while switch catch else do try return function class const let var new typeof await async import export default throw case break continue delete void yield this super def lambda fn func fun local end package true false null undefined'.split(' '))
const COMPARE: Record<string, string> = { '===': '严格相等', '!==': '严格不等', '==': '宽松相等', '!=': '宽松不等', '>=': '大于等于', '<=': '小于等于', '>': '大于', '<': '小于' }
const MATH_NAMES = new Set(['round', 'floor', 'ceil', 'trunc', 'abs', 'max', 'min'])
const MATH_DESC: Record<string, { title: string; note: string }> = {
  round: { title: '四舍五入', note: '取最近的整数，正好落在两个整数中间时朝正无穷方向取较大的整数（2.5 得 3，-2.5 得 -2）；NaN 仍为 NaN' },
  floor: { title: '向下取整', note: '取不大于原数的最大整数，负数也向下' },
  ceil: { title: '向上取整', note: '取不小于原数的最小整数' },
  trunc: { title: '截断取整', note: '直接去掉小数部分' },
  abs: { title: '取绝对值', note: '负数转为对应的正数' },
  max: { title: '取较大值', note: '返回参数中的最大值' },
  min: { title: '取较小值', note: '返回参数中的最小值' },
}
// 按顶层逗号拆分 Math.max(...) 的参数，忽略括号与引号内的逗号
function splitArgs(text: string): string[] {
  const args: string[] = []
  let depth = 0, quote = '', cur = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) { cur += c; if (c === '\\') cur += text[++i] ?? ''; else if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'" || c === '`') { quote = c; cur += c; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    if (c === ',' && depth === 0) { args.push(cur.trim()); cur = ''; continue }
    cur += c
  }
  if (cur.trim()) args.push(cur.trim())
  return args
}
// 找到某个 Math.xxx( 的配对右括号，返回参数文本与结束下标；未闭合返回 undefined
function mathArgs(text: string, name: string): { inner: string; end: number } | undefined {
  const m = new RegExp(`Math\\.${name}\\s*\\(`).exec(text)
  if (!m) return undefined
  const open = m.index + m[0].length - 1, close = closingParen(text, open)
  if (close < open) return undefined
  return { inner: text.slice(open + 1, close), end: close + 1 }
}
// 用真实 Math.* 计算结果生成示例：有数字参数时用参数本身，否则用固定的正负边界例子
const mathExample = (name: string, _args: string[]): string => {
  const samples: Record<string, string[][]> = {
    round: [['2.5'], ['-2.5']], floor: [['2.5'], ['-2.5']], ceil: [['2.1'], ['-2.1']],
    trunc: [['2.9'], ['-2.9']], abs: [['-3'], ['3']], max: [['1', '3'], ['1', '0']], min: [['1', '3'], ['1', '2']],
  }
  const operations: Record<string, (...values: number[]) => number> = {
    round: Math.round, floor: Math.floor, ceil: Math.ceil,
    trunc: Math.trunc, abs: Math.abs, min: Math.min, max: Math.max,
  }
  if (!Object.hasOwn(operations, name)) return ''
  const fn = operations[name]
  const calls = samples[name] ?? [['1'], ['2']]
  return cut('如 ' + calls.map((xs) => `Math.${name}(${xs.join(', ')}) 得 ${fn(...xs.map(Number))}`).join('，'), 160)
}
// 识别表达式最外层（不在任何 Math 调用参数内）的 Math.xxx 调用
function topLevelMath(expr: string): string[] {
  const found: string[] = []
  let i = 0, depth = 0, quote = ''
  while (i < expr.length) {
    const c = expr[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; i++; continue }
    if (c === '"' || c === "'" || c === '`') { quote = c; i++; continue }
    if (c === '(' || c === '[' || c === '{') { depth++; i++; continue }
    if (c === ')' || c === ']' || c === '}') { depth--; i++; continue }
    const m = /^Math\.([A-Za-z]+)\s*\(/.exec(expr.slice(i))
    if (m && depth === 0 && !expr[i - 1]?.match(/[\w$.]/)) {
      const call = mathArgs(expr.slice(i), m[1])
      if (call && MATH_NAMES.has(m[1]) && !found.includes(m[1])) found.push(m[1])
      i += call ? call.end : m[0].length
      continue
    }
    i++
  }
  return found
}
const cut = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + '…' : value

function clean(value: string): string {
  let out = '', quote = ''
  for (let i = 0; i < value.length && i < 4000; i++) {
    const c = value[i], n = value[i + 1]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; out += ' '; continue }
    if (c === '/' && n === '/') break
    if (c === '/' && n === '*') { const end = value.indexOf('*/', i + 2); out += ' '; if (end < 0) break; i = end + 1; continue }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += ' '; continue }
    out += c
  }
  return out.replace(/\s+/g, ' ').trim()
}

function resolveFunctionName(src: string, parser: Parser, offset: number): string | undefined {
  try {
    const lineStart = src.lastIndexOf('\n', offset - 1) + 1
    const lineEnd = src.indexOf('\n', offset)
    const head = src.slice(lineStart, offset), rest = src.slice(offset, lineEnd < 0 ? src.length : lineEnd)
    const firstNonSpace = head.search(/\S/)
    if (firstNonSpace >= 0) offset = lineStart + firstNonSpace
    else {
      const nextNonSpace = rest.search(/\S/)
      offset = nextNonSpace >= 0 ? offset + nextNonSpace : offset
    }
    let node: Node | null = parser.parse(src).resolveInner(offset, 1) as Node
    for (let guard = 0; node && guard < 400; guard++, node = node.parent) {
      if (node.name === 'FunctionDeclaration' || node.name === 'MethodDeclaration') {
        const nameNode = node.getChild('VariableDefinition') ?? node.getChild('PropertyDefinition')
        const name = nameNode ? src.slice(nameNode.from, nameNode.to).trim() : ''
        if (IDENT.test(name) && !KEYWORDS.has(name)) return name
      }
      if (node.name === 'VariableDeclaration') {
        const kids = node.getChildren('VariableDefinition'), name = kids.length === 1 ? src.slice(kids[0].from, kids[0].to).split(':')[0].trim() : ''
        if ((/=>|\bfunction\b/.test(src.slice(node.from, node.to))) && IDENT.test(name) && !KEYWORDS.has(name)) return name
      }
    }
  } catch { /* 解析失败时不暴露函数名 */ }
  return undefined
}

function identifiersIn(part: string): string[] {
  return [...new Set((part.match(/(?<![\w$.])[A-Za-z_$][\w$]{0,59}(?![\w$])/g) ?? []).filter((v) => !KEYWORDS.has(v)))].slice(0, 4)
}

function callsIn(part: string): string[] {
  return [...new Set((part.match(/\b[A-Za-z_$][\w$]{0,59}\s*\(/g) ?? []).map((v) => v.replace(/\s*\($/, '')))].filter((v) => !KEYWORDS.has(v) && IDENT.test(v))
}

// 从 `if (` 后的位置出发，按括号深度找到配对的 `)`，返回其下标；未闭合时返回 -1
function closingParen(s: string, open: number): number {
  let depth = 0, quote = ''
  for (let i = open; i < s.length; i++) {
    const c = s[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue }
    if (c === '(') depth++
    else if (c === ')' && --depth === 0) return i
  }
  return -1
}

function firstComparison(cond: string): string {
  const ops = ['===', '!==', '>=', '<=', '==', '!=', '>', '<']
  let best = '', at = Infinity
  for (const op of ops) {
    let from = 0
    while (from <= cond.length) {
      const i = cond.indexOf(op, from)
      if (i < 0) break
      if (i < at) { at = i; best = op }
      break
    }
  }
  return best
}

// 分支内、条件之后的动作描述
function branchAction(rest: string): string | undefined {
  const body = rest.replace(/^\s*\{\s*/, '')
  const call = body.match(/^([A-Za-z_$][\w$]{0,59})\s*\(/)?.[1]
  if (/^return\b/.test(body)) return call ? `命中时提前返回 ${call} 的结果` : '命中时提前返回结果'
  if (/^throw\b/.test(body)) return '命中时抛出异常'
  if (/^(?:break|continue)\b/.test(body)) return body.startsWith('break') ? '命中时跳出循环' : '命中时进入下一轮循环'
  if (/^await\s+([A-Za-z_$][\w$]{0,59}(?:\.[A-Za-z_$][\w$]{0,59})*)\s*\(/.test(body)) return `命中时等待 ${body.match(/^await\s+([A-Za-z_$][\w$]{0,59}(?:\.[A-Za-z_$][\w$]{0,59})*)/)![1]} 完成`
  if (call && !KEYWORDS.has(call)) return `命中时调用 ${call}`
  return undefined
}

function factsOf(raw: string, line: number, name?: string): Fact[] {
  const s = clean(raw), out: Fact[] = []
  const push = (kind: Kind, title: string, action: string, detail: string, check: string, example: string, concept: string, score: number) =>
    out.push({ line, title: `${name ? name + ' ' : ''}${title}（第 ${line} 行）`, action, detail, check, example, concept, score, kind })
  const thrown = /^\s*throw\b/.test(s)
  const ifHead = /^\s*if\s*\(/.exec(s)
  const condEnd = ifHead ? closingParen(s, ifHead[0].length - 1) : -1
  const cond = ifHead && condEnd > 0 ? clean(s.slice(ifHead[0].length, condEnd)) : ''
  const condRest = ifHead && condEnd > 0 ? s.slice(condEnd + 1) : ''
  const condAction = cond ? branchAction(condRest) : undefined
  const earlyReturn = /^\s*(?:\{\s*)?return\b/.test(condRest)
  const earlyThrow = /^\s*(?:\{\s*)?throw\b/.test(condRest)
  const mathCall = /^Math\.([A-Za-z]+)\s*\(/.exec(s)
  if (mathCall && MATH_NAMES.has(mathCall[1])) {
    const m = mathCall[1], desc = MATH_DESC[m], call = mathArgs(s, m)
    const args = call ? splitArgs(call.inner) : []
    const argsLabel = args.length ? `（参数 ${args.join('、')}）` : ''
    push('call', `调用 Math.${m} ${desc.title}`, `调用 Math.${m} ${desc.title}${argsLabel}`, `Math.${m} 返回一个新数值，${desc.note}；入参为 NaN 时结果为 NaN，空参数会得到 NaN 或 ±Infinity。`, `用边界输入验证结果：${mathExample(m, args)}；再确认 NaN 或空参数的兜底。`, mathExample(m, args), `Math.${m} · ${desc.title}`, 78)
    return out
  }
  if (thrown || earlyThrow) push('error', thrown ? '抛出异常' : '条件失败时抛错', thrown ? '执行 throw，中断当前路径并抛出错误' : '条件命中时执行 throw，跳过后续语句', '抛出的错误会交给上层调用者处理；未命中时继续正常流程。', '检查上层是否有 try/catch 或错误回调，并确认未命中时路径也能结束。', `${name ?? 'fn'} 在边界输入下验证：命中条件抛出，未命中继续执行。`, '异常与控制流', 90)
  if (cond) {
    const calls = callsIn(cond), vars = identifiersIn(cond.replace(/[^A-Za-z0-9_$.\s]/g, ' ')), cmp = firstComparison(cond)
    const bindArg = /^\(\s*(?:[A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*\)\s*=/.exec(condRest)?.[1]?.trim()
    const branchCalls = condAction?.match(/^(?:await|调用)\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/)?.[1]
    let check = '用正好落在比较边界两侧的输入验证分支是否按预期进入或跳过。', example = `${name ?? 'fn'} 输入比较边界与非法值，观察进入分支后执行什么。`
    if (bindArg && branchCalls) {
      check = `构造使 ${cond} 不成立的结果，确认解构失败后继续执行而非抛出；成功时 ${branchCalls} 收到 ${bindArg}。`
      example = `${name ?? 'fn'} 在 ${branchCalls} 返回 ${cond} 不匹配的值时，跳过本行继续下一步。`
    } else if (cmp && vars.length) check = `取边界值验证：当 ${cond} 成立与不成立时，分支分别执行什么。`
    const detail = `${calls.length ? `调用 ${calls.join('、')} 检查 ${vars.join('、') || '输入'} 是否满足条件` : `检查 ${vars.join('、') || '条件'}`}${cmp ? `，使用${COMPARE[cmp] ?? '比较'}` : ''}，满足条件时进入分支${condAction ? `，${condAction}` : ''}`
    push('branch', `${calls.length ? '调用 ' + calls[0] + '，' : ''}${condAction ?? '条件分支'}`, detail, detail, check, example, cmp ? `${COMPARE[cmp] ?? '比较'}与边界` : calls.length ? `${calls[0]} 条件检查` : '条件分支', 95)
  }
  const returnStmt = /^\s*return\b/.exec(s)
  if (!earlyReturn && returnStmt) {
    const retExpr = s.slice(returnStmt[0].length).replace(/;\s*$/, '').trim()
    const retCall = /^([A-Za-z_$][\w$]{0,59})\s*\(/.exec(retExpr)
    const retMath = retExpr ? topLevelMath(retExpr) : []
    const innerMath = retExpr ? [...new Set([...retExpr.matchAll(/Math\.([A-Za-z]+)\s*\(/g)].map(m => m[1]).filter(n => MATH_NAMES.has(n)))] : []
    const mathConcept = (retMath[0] ?? innerMath[0]) ? `Math.${retMath[0] ?? innerMath[0]} · ${MATH_DESC[retMath[0] ?? innerMath[0]].title}` : undefined
    const subject = (retCall && !KEYWORDS.has(retCall[1]) ? retCall[1] : name) ?? '返回值'
    const concept = mathConcept ?? (retCall && !KEYWORDS.has(retCall[1]) ? `${subject} 返回值` : `${subject} 返回值`)
    let detail = retCall && !KEYWORDS.has(retCall[1]) ? `调用 ${retCall[1]} 并把结果作为返回值交给调用方` : retExpr ? `把表达式 ${cut(retExpr, 80)} 的结果交给调用方` : '把结果交回调用方'
    let check = '核对返回值的类型与调用方断言是否一致。', example = `${name ?? 'fn'} 的返回值符合调用方预期。`
    if (retMath[0]) {
      const m = retMath[0], call = mathArgs(retExpr, m), args = call ? splitArgs(call.inner) : []
      detail = `返回 Math.${m} ${MATH_DESC[m].title} 后的数值，${MATH_DESC[m].note}`
      check = `用边界输入验证返回值：${mathExample(m, args)}。`
      example = mathExample(m, args)
    } else if (innerMath[0]) {
      const m = innerMath[0], call = mathArgs(retExpr, m), args = call ? splitArgs(call.inner) : []
      detail = `结果取自嵌套的 Math.${m}（${MATH_DESC[m].title}），外层变换在数学运算之后执行`
      check = `先验证内层：${mathExample(m, args)}；再确认外层变换。`
      example = mathExample(m, args)
    }
    push('return', `返回${retCall && !KEYWORDS.has(retCall[1]) ? ` ${retCall[1]} 的结果` : retMath[0] ? ` Math.${retMath[0]} 的结果` : retExpr ? '结果' : ''}`, detail, detail, check, example, concept, 80)
  }
  const awaited = [...new Set((s.match(/\bawait\s+([A-Za-z_$][\w$]{0,59}(?:\.[A-Za-z_$][\w$]{0,59})*)\s*\(/g) ?? []).map((v) => v.replace(/^await\s+/, '').replace(/\s*\($/, '')))]
  if (awaited.length) push('await', `等待 ${awaited[0]} 完成`, `用 await 等待 ${awaited[0]} 返回的 Promise 落定`, `结果在 Promise 落定后才继续执行；${awaited[0]} 失败时需要由 try/catch 或调用方处理。`, '覆盖成功、拒绝与取消路径，确认后续依赖结果正确。', `${name ?? 'fn'} 在 ${awaited[0]} 失败时不会继续使用结果。`, 'async/await', 86)
  else if (/\.(?:then|catch|finally)\s*\(/.test(s)) push('await', '链式处理异步结果', '通过 Promise 回调继续异步流程', 'then 接收结果，catch 捕获拒绝，finally 做收尾。', '确认拒绝分支被处理。', '模拟 Promise 拒绝，检查是否进入 catch。', 'Promise 链', 82)
  const tr = s.match(/\.(filter|map|reduce)\s*\(/)
  if (tr) {
    const which = tr[1], open = tr.index! + tr[0].length - 1, close = closingParen(s, open), callback = close > open ? s.slice(open + 1, close) : ''
    const cbMath = [...new Set([...callback.matchAll(/Math\.([A-Za-z]+)\s*\(/g)].map(m => m[1]).filter(n => MATH_NAMES.has(n)))]
    const detail = which === 'filter' ? '用 .filter 保留回调返回真值的元素，结果数量可能减少，原数组不变' : which === 'map' ? '用 .map 把每个元素映射成一个新值，结果长度与原数组相同' : '用 .reduce 用初值逐个合并元素，返回单个累积结果'
    const cbConcept = cbMath.length ? ` · ${cbMath.map(n => `Math.${n} ${MATH_DESC[n].title}`).join('、')}` : ''
    const cbCheck = cbMath.length ? `首元素按 Math.${cbMath[0]} 计算：${mathExample(cbMath[0], ['0'])}；并验证空数组。` : undefined
    push(which as Kind, `.${which} 处理列表`, detail, detail, cbCheck ?? (which === 'reduce' ? '确认初值类型与累积回调一致，并验证空数组时的结果。' : '验证空数组与全真、全假或重复元素下的结果。'), `给 ${name ?? 'fn'} 传入空数组和重复值，观察 .${which} 的结果。`, `.${which} 变换${cbConcept}`, 84)
  }
  const decl = s.match(/^(?:export\s+)?(const|let|var)\s+([A-Za-z_$][\w$]{0,59})\s*(?::\s*([^=]+))?=\s*(.*)$/)
  if (decl) {
    const [, how, v, type, rhs] = decl
    if (type?.trim()) push('type', `声明并初始化 ${v}`, `以 ${how} 声明 ${v} 并标注类型`, '类型约束只影响静态检查，运行时仍需保证赋值与其一致。', '传入不符合该类型约束的值时，检查编辑器或编译器是否报错。', `${name ?? 'fn'} 中 ${v} 的赋值与声明类型一致。`, '类型约束', 52)
    else if (/=>|\bfunction\b/.test(rhs)) push('call', `定义函数 ${v}`, `用 ${how} 把匿名函数绑定到 ${v}`, '之后通过调用名引用它；函数体内的代码在调用时才执行。', '确认调用点传入的参数与函数形参一致。', `调用 ${v} 一次并确认返回结果。`, '函数值与箭头函数', 60)
    else push('init', `${how} 初始化 ${v}`, `用 ${how} 声明 ${v} 并赋初始值`, how === 'const' ? 'const 绑定之后不能重新赋值，对象内部属性仍可变化。' : '之后可以重新赋值，注意后续写入对依赖它的逻辑可见。', '验证初始值以及后续分支对该值的读取。', `${name ?? 'fn'} 中 ${v} 的初始值和后续写入保持一致。`, '变量初始化', 40)
  } else if (/^(?:export\s+)?(?:type|interface|enum|class)\s+[A-Za-z_$]/.test(s) || /^\s*(?:[A-Za-z_$][\w$]{0,59}\s*\??\s*:\s*\S|\([^)]*\)\s*:\s*\S)/.test(s)) {
    const label = s.match(/\b(?:type|interface|enum|class)\s+([A-Za-z_$][\w$]{0,59})/)?.[1]
    push('type', label ? `声明 ${label} 类型` : '声明类型', '声明类型或标注类型约束', '类型约束在编译期生效，运行时需要校验兜底。', '检查字段或参数是否符合声明类型。', `${name ?? 'fn'} 对入参做运行时校验。`, '类型约束', 45)
  } else if (!/^(?:if|for|while|switch|try|catch|throw|return|import|export|function)\b/.test(s) && /(?:\+\+|--|\+=|-=|\*=|=)/.test(s) && !/(?:===|!==|>=|<=|==|!=)/.test(s)) {
    push('state', '更新状态', '对变量或集合执行写入', '写入后后续读取能看到新值，注意重复执行或并发调用。', '连续执行两次，确认结果幂等或按预期累加。', `${name ?? 'fn'} 被调用两次后状态值符合预期。`, '状态更新', 50)
  } else if (out.length === 0) {
    const leadCall = /^(await\s+)?([A-Za-z_$][\w$]{0,59}(?:\.[A-Za-z_$][\w$]{0,59})*)\s*\(/.exec(s)
    const leadArgs = leadCall ? closingParen(s, leadCall[0].length - 1) : -1
    const argCount = leadCall && leadArgs > 0 ? splitArgs(s.slice(leadCall[0].length, leadArgs)).length : 0
    const callName = leadCall && !KEYWORDS.has(leadCall[2]) ? leadCall[2] : callsIn(s)[0]
    if (callName) push('call', `调用 ${callName}`, `调用 ${callName} 并传入 ${argCount ? `${argCount} 个` : ''}参数`, '参数与返回值决定调用方假设，注意结果是否被使用。', '检查参数顺序和返回值处理。', `${name ?? 'fn'} 中 ${callName} 的参数与预期一致。`, `${callName} 调用`, 35)
  }
  return out
}

export function explainChange(evidence: Evidence, text: string, depth: Depth): Step | undefined {
  const norm = text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
  const lines = norm.split('\n'), total = lines.length
  if (evidence.added.size === 0 || total === 0) return undefined
  const keys = [...evidence.added.keys()].filter((n) => Number.isInteger(n) && n >= 1 && n <= total).sort((a, b) => a - b)
  const facts: Fact[] = []
  for (const line of keys) {
    if (facts.length >= MAX_FACTS) break
    const raw = lines[line - 1] ?? ''
    if (!raw.trim() || raw.length > MAX_LINE || evidence.added.get(line) !== raw || [...clean(raw)].every(c => ' [](){};,:'.includes(c)) || /^\s*(?:import|export\s+from|export\s+\*|\/\/|\*|\/\*)/.test(raw)) continue
    facts.push(...factsOf(raw, line))
  }
  if (facts.length === 0) return undefined
  facts.sort((a, b) => b.score - a.score || a.line - b.line)
  const anchor = facts[0]
  const leadCallName = facts.every(f => f.kind === 'call') ? /^([A-Za-z_$][\w$]*) /.exec(facts[0].title)?.[1] ?? null : null
  const parser = PARSERS['.' + (evidence.path.split('/').pop() ?? '').split('.').pop()?.toLowerCase()]
  let name: string | undefined
  if (parser && Buffer.byteLength(norm, 'utf8') <= MAX_BYTES && !leadCallName) {
    let offset = 0
    for (let i = 0; i < anchor.line - 1; i++) offset += lines[i].length + 1
    name = resolveFunctionName(norm, parser, offset)
  }
  if (name) {
    const primary = factsOf(lines[anchor.line - 1] ?? '', anchor.line, name).sort((a, b) => b.score - a.score || a.line - b.line)[0]
    if (primary) Object.assign(anchor, primary, { score: anchor.score, kind: anchor.kind })
  }
  const fromLine = Math.max(1, Math.min(anchor.line - 10, total - MAX_SPAN + 1)), toLine = Math.min(total, fromLine + MAX_SPAN - 1)
  const picked: Fact[] = []
  for (const f of [anchor, ...facts]) {
    if (picked.length >= 3) break
    if (f.line < fromLine || f.line > toLine || picked.some((p) => p.line === f.line || (p.kind === f.kind && Math.abs(p.line - f.line) <= 2))) continue
    picked.push(f)
  }
  picked.sort((a, b) => a.line - b.line)
  const where = name ?? (evidence.path.split('/').pop() ?? '改动')
  const clause = (value: string) => value.replace(/[。.]+$/, '')
  const withCheck = depth !== 'intro'
  const notes: Note[] = picked.map((f) => ({
    line: f.line,
    title: cut(f.title, 120),
    body: cut(`第 ${f.line} 行：${clause(f.detail)}。${withCheck ? `检查：${clause(f.check)}。` : ''}`, 1800),
    ...(depth === 'deep' ? { detail: cut(`为什么重要：${clause(f.check)}。下一步用例子验证：${clause(f.example)}。`, 1200) } : {}),
  }))
  const titleWhere = name && anchor.title.startsWith(`${name} `) ? name : where
  const actionSuffix = name && anchor.title.startsWith(`${name} `) ? anchor.title.slice(name.length + 1) : anchor.action
  const summary = `本次改动重点是 ${titleWhere} 的${clause(anchor.action)}；需要注意：${clause(anchor.check)}。`
  const isCall = anchor.kind === 'call' || anchor.kind === 'await'
  const lineRef = `第 ${anchor.line} 行`
  const whereLine = isCall ? `在 ${where} 里，${lineRef}` : lineRef
  const explanation = `${whereLine}${isCall ? '会先计算并拿到结果' : '会按这一行的规则处理'}；${clause(anchor.detail)}。`
  const example = clause(anchor.example)
  const mathCall = /^如 (Math\.[A-Za-z]+)\(/.exec(example)
  const roundPair = anchor.concept.startsWith('Math.round') || example.includes('Math.round(')
  const mathTarget = mathCall?.[1] ?? (anchor.concept.startsWith('Math.') ? anchor.concept.split(' ')[0] : undefined)
  const predict = mathCall
    ? `${mathCall[1]} 在 2.5 和 -2.5 时结果分别是什么？`
    : roundPair
      ? 'Math.round 在 2.5 和 -2.5 时结果分别是什么？'
      : `把 ${lineRef} 的输入换成边界值或非法值，${anchor.concept} 的结果会有什么变化？`
  const answer = mathCall
    ? `${example}（${clause(anchor.detail)}）。`
    : roundPair
      ? `Math.round(2.5) 得 ${Math.round(2.5)}，Math.round(-2.5) 得 ${Math.round(-2.5)}：正好在中间时取较大的整数，${clause(anchor.detail)}。`
      : `${example}（${clause(anchor.detail)}）。`
  const challenge = mathTarget
    ? `把 ${mathTarget} 的输入换成 NaN 或空参数，结果会怎样？`
    : `如果 ${lineRef} 的条件不成立或输入变了，${titleWhere} 后续会走哪条路径？`
  const solution = `先对照 ${lineRef}：${clause(anchor.detail)}。再看例子：${example}。最后口头说明换成 NaN、空参数或跨过边界值时的实际变化。`
  return {
    title: cut(`${titleWhere} ${actionSuffix}`, 120),
    summary: cut(summary, 1200),
    files: [{ path: evidence.path, fromLine, toLine, notes }],
    lesson: {
      concept: cut(anchor.concept, 64),
      explanation: cut(explanation, 600),
      predict: cut(predict, 250),
      answer: cut(answer, 600),
      challenge: cut(challenge, 250),
      solution: cut(solution, 600),
      file: 1,
      note: Math.max(1, picked.indexOf(anchor) + 1),
    },
  }
}
