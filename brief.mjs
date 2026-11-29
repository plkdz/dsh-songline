/**
 * 开机简报的渲染层：把读到的状态拼成九段文字，交给 index.mjs 挂到这轮请求前面。
 *
 * 三条底线，写代码时一直守着：
 *
 * 1. **renderBrief 绝不抛异常。** 它挂在每一轮的第一步，抛一次就把整场会话挡住 ——
 *    简报只是附带信息，坏了最多是「这次没看见」，不能是「这次动不了」。所以除了内部
 *    逐段兜底，最外层还包了一层 catch，出错也只吐一行说明。
 * 2. **读不到就写「无」，并说清是哪一种「无」。** 「没有记录」和「目录不存在」对读的人
 *    是两件事：前者是没人写过，后者是路径错了或者插件装错了地方。混成一个字就查不出问题。
 * 3. **不为了填满而编。** 九段全空是允许的结果，不是失败。
 *
 * 设计说明见 README「它做什么」与「简报读的两份外部材料」两节。
 *
 * 这个模块**不吃任何 npm 包、不吃 DSH 的任何包**，只吃 node 内置模块和同目录的
 * `store.mjs`。理由是它得能当普通 node 模块 `node brief.mjs` 一样直接跑起来自测 ——
 * 插件加载失败一次，整个 cordis.patch 就回滚，不想为了渲染再搭一条依赖链。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { activeNamedCount, isExpired, takenStaleMs } from './store.mjs'

/**
 * 简报读的两个数据源根：`<root>/memory/recent` 和 `<root>/todos`。
 *
 * 入口在注入前按会话 cwd 传进来；空串表示「这一场没有工作区根」，对应段一律写「无」。
 * 不在模块里写死路径 —— 这是要发给别人用的插件，路径只有使用方能决定。
 */
let workspaceRoot = ''

/**
 * 换配置。
 * @param input.workspaceRoot - 工作区根；空串表示没有。
 * @param input.briefLines - 简报目标行数。
 * @param input.focusChars - 焦点正文的显示上限（字数）。
 */
export function configureBrief({ workspaceRoot: root, briefLines, focusChars } = {}) {
  if (typeof root === 'string') workspaceRoot = root.trim()
  if (Number.isInteger(briefLines) && briefLines > 0) {
    rowsTarget = briefLines
    rowsHard = briefLines + 12
  }
  if (Number.isInteger(focusChars) && focusChars > 0) focusLimit = focusChars
}

/**
 * 记忆根目录（`<root>/memory/recent`）。
 * @returns 目录路径；没有工作区根时返回空串，读取端会按「目录不存在」处理。
 */
function memoryRoot() {
  return workspaceRoot.length === 0 ? '' : join(workspaceRoot, 'memory', 'recent')
}

/**
 * 大栈快照目录（`<root>/todos`）。
 * @returns 目录路径；同上。
 */
function todosRoot() {
  return workspaceRoot.length === 0 ? '' : join(workspaceRoot, 'todos')
}

/**
 * 当前工作区根。`tools.mjs` 核 `现场` 里的 todos 引用时也用它。
 * @returns 绝对路径，或空串。
 */
export function getWorkspaceRoot() {
  return workspaceRoot
}

/**
 * 估算行数用的终端宽度。80 列是 HTML/终端的老约定，不是什么实测值 —— 这里的「行数」本身
 * 就是个代理指标（1200 字符约 840 token，真正要守的是量级），拿它判断该不该
 * 压缩够用了，不必精确到真实渲染宽度。
 */
const COLUMNS = 80

/** 目标行数：超过就开始压缩可压段。入口可通过 `Config.briefLines` 覆盖。 */
let rowsTarget = 28

/** 软上限：压完还超，就不再压核心段，改成折叠成指针。比目标高出一截，留出压缩的余地。 */
let rowsHard = 40

/** 记忆段最多几句。 */
const MEMORY_LIMIT = 5

/** 警示段最多几条。 */
const WARN_LIMIT = 6

/** 记忆里单句最多几个字：超过就截断，原文在文件里随时能回查。 */
const MEMORY_CHARS = 26

/**
 * 认领多久算「可能卡住」。只用来在提示语里说给人听（「认领超 2 小时 1 条」）。
 *
 * 真正的判断用 `store.takenStaleMs()` —— 指纹那边也得用同一个值才同步得上，
 * 两处各写一份迟早会漂。
 */
function staleTakenHours() {
  return takenStaleMs() / (60 * 60 * 1000)
}

/** 队列标题在简报里最多显示多少字。超了加「…」，全文用 reg_get 看。 */
const QUEUE_TITLE_CHARS = 40

/** 焦点正文最多显示多少字，入口可通过 `Config.focusChars` 覆盖。超了折叠成「前 N 字 + 共 M 字」，一个字都不丢。 */
let focusLimit = 200

/**
 * pending 超过这个数就在简报里加一句「积压」提示。
 *
 * 这是**拍的值**，不是算出来的：12 条以内一行放得下、也还清得动，再多就该催了。
 * 嫌吵就调大，嫌不够早报警就调小 —— 阈值按观感定。
 */
const QUEUE_WARN_COUNT = 12

// ---------------------------------------------------------------- 小工具

/** 两位补零。 */
const pad = (n, width = 2) => String(n).padStart(width, '0')

/** 本地日期 `YYYY-MM-DD`。不用 toISOString：那是 UTC，跨零点会差一天。 */
function ymd(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 本地时刻 `YYYY-MM-DD HH:mm`，简报第一行用。 */
function stamp(date) {
  return `${ymd(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 会话 id 的短形式。
 *
 * 规格写「前 8 位」，但裸切 8 位会把 `session-97a1b6d0-...` 切成 `session-`，一点信息都
 * 没有。所以按「`session-` 之后的前 8 位」取，显示成 `session-97a1b6d0` ——
 * 的样例一致。
 */
function shortSession(sessionId) {
  const id = String(sessionId ?? '').trim()
  if (id.length === 0) return '未知'
  const head = 'session-'
  return id.startsWith(head) ? `${head}${id.slice(head.length, head.length + 8)}` : id.slice(0, 8)
}

/** 两个本地日期之间差几个日历天。用日历差而不是毫秒差，是为了「昨天」不会在凌晨 1 点算错。 */
function calendarDayDiff(now, then) {
  const a = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const b = new Date(then.getFullYear(), then.getMonth(), then.getDate())
  return Math.round((a.getTime() - b.getTime()) / 86400000)
}

/**
 * 过去的时刻说成相对话：`12 分钟前` / `3 小时前` / `昨天` / `2 天前`。
 *
 * 时间一律用相对说法，绝对时间只在第一行。相对说法对读的人更有用：
 * 「三小时前我在这件事上」是判断值不值得接手的依据，「17:05:12」还得自己减。
 *
 * @param value - ISO 字符串或毫秒数。
 * @param now - 当前时刻。
 * @returns 相对说法；解析不出来就是 `undefined`，由调用方决定写什么。
 */
function agoText(value, now) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
  if (!Number.isFinite(t)) return undefined
  const then = new Date(t)
  const diff = now.getTime() - t
  if (diff < 0) return '刚刚'

  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`

  const days = calendarDayDiff(now, then)
  if (days <= 0) return `${Math.floor(minutes / 60)} 小时前`
  if (days === 1) return '昨天'
  return `${days} 天前`
}

/**
 * 将来的时刻说成相对话：`40 分钟后` / `3 小时后` / `2 天后`。规矩的 `until` 用它。
 *
 * @param value - ISO 字符串或毫秒数。
 * @param now - 当前时刻。
 * @returns 相对说法；解析不出来就是 `undefined`。
 */
function aheadText(value, now) {
  const t = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
  if (!Number.isFinite(t)) return undefined
  const diff = t - now.getTime()
  if (diff <= 0) return '刚刚'

  const minutes = Math.ceil(diff / 60000)
  if (minutes <= 1) return '1 分钟后'
  if (minutes < 60) return `${minutes} 分钟后`
  const hours = Math.ceil(minutes / 60)
  if (hours < 24) return `${hours} 小时后`
  return `${Math.ceil(hours / 24)} 天后`
}

/** 截断并留记号：宁可显示「…」也不假装那句话就这么短。 */
function clip(text, max) {
  const value = String(text ?? '').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/**
 * 估算显示宽度：中日韩字符和全角符号按两列算。只用来判断要不要压缩，不需要精确。
 * @param text - 一行文本。
 * @returns 估算的列数。
 */
function displayWidth(text) {
  let width = 0
  for (const ch of text) width += /[\u2e80-\uffef]/.test(ch) ? 2 : 1
  return width
}

/**
 * 估算这几行排版出来占多少行。超过 80 列的会被折行，折出来的才算数 —— 否则「一行一段」
 * 永远是 10 行，那三层压缩就永远触发不了。
 *
 * @param lines - 文本行。
 * @returns 估算行数。
 */
export function estimateRows(lines) {
  let rows = 0
  for (const line of lines) rows += Math.max(1, Math.ceil(displayWidth(line) / COLUMNS))
  return rows
}

// ---------------------------------------------------------------- 读记事

/**
 * 读 `memory/recent` 最近几天里 `-` 开头的行。
 *
 * 只读 `days` 天，从今天往前数。目录不存在、文件不存在、权限不够 —— 一律当作「这天没有
 * 记事」，绝不抛：简报少一段远好过整个会话被挡住。
 *
 * @param days - 往前读几天，默认 3。
 * @param now - 当前时刻，测试时注入，免得结果随真实时间漂。
 * @returns `{ days: [{ date, lines }], files }`。`files` 是目录里真正读到的文件名，调用方
 *   靠它区分「目录不存在」和「有文件但没记事」这两种「无」。
 */
export function readMemoryRecent(days = 3, now = new Date()) {
  let names = []
  try {
    names = readdirSync(memoryRoot())
  } catch {
    // 目录不存在 / 不可读：当成没有记事，接着往下走。
  }

  const wanted = []
  for (let i = 0; i < Math.max(1, days); i += 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
    wanted.push(ymd(date))
  }

  const result = { days: [], files: [] }
  for (const label of wanted) {
    const name = `${label}.md`
    if (!names.includes(name)) continue
    let text
    try {
      text = readFileSync(join(memoryRoot(), name), 'utf8')
    } catch {
      continue
    }
    result.files.push(name)
    const lines = text
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => /^-\s+/.test(line))
      .map(line => line.replace(/^-\s+/, '').trim())
      .filter(line => line.length > 0)
    if (lines.length > 0) result.days.push({ date: label, lines })
  }
  return result
}

/**
 * 把一条记事压成一句短标题。
 *
 * 这是机械摘要，不是理解：取第一个分句、去掉行首时刻和 markdown 记号、超长就截断。拿不准
 * 语义，也不假装拿得准 —— 剩下的原文在文件里，需要时自己去读。长度一律软代价。
 *
 * @param line - 记事的正文（已去掉 `- `）。
 * @returns 短标题。
 */
function condense(line) {
  let text = String(line).replace(/`/g, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim()
  text = text.replace(/^\d{1,2}:\d{2}\s*/, '')
  // 括号也算分句边界，否则「建一个独立的公开库（规则单独一份）」会被从括号
  // 中间截掉半句，读起来像坏了。
  const cut = text.search(/[：:；;。，,、（(]/)
  if (cut >= 3) text = text.slice(0, cut)
  return clip(text, MEMORY_CHARS)
}

// ---------------------------------------------------------------- 读大栈

/**
 * 从一份快照里抽块标题。
 *
 * 优先级分三层，因为四块待办通常是 `###`，但有的快照直接平铺 `- [ ] **名字**`：
 * `###` 够 4 个就只报它；不够再补 `##`；再不够才用条目的粗体名字。
 *
 * @param text - 快照全文。
 * @returns 短标题数组，去重，最多 8 个。
 */
function extractBlocks(text) {
  const third = []
  const second = []
  const items = []

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    const heading = /^(#{2,3})\s+(.+)$/.exec(line)
    if (heading !== null) {
      const title = shortBlockTitle(heading[2])
      if (title.length === 0) continue
      if (heading[1].length === 3) third.push(title)
      else second.push(title)
      continue
    }
    const item = /^-\s*\[[ xX]\]\s*\*\*(.+?)\*\*/.exec(line)
    if (item !== null) {
      const title = shortBlockTitle(item[1])
      if (title.length > 0) items.push(title)
    }
  }

  const pool = third.length >= 4 ? third : [...third, ...second, ...items]
  const seen = new Set()
  const out = []
  for (const title of pool) {
    if (seen.has(title)) continue
    seen.add(title)
    out.push(title)
    if (out.length >= 8) break
  }
  return out
}

/**
 * 块标题去噪：去掉括号里的补充说明（路径、状态、篇幅），只留「这块叫什么」。
 * 例：`寄存器组（方案附在别处，已定稿、未实施）` → `寄存器组`。
 *
 * @param title - 原始标题。
 * @returns 短标题。
 */
function shortBlockTitle(title) {
  return String(title)
    .replace(/`[^`]*`/g, '')
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/[*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 读 `todos/` 里最新的一份快照。
 *
 * 「最新」按文件名倒序取：文件名前缀是 `YYYY-MM-DD_HH-mm`，字典序就是时间序 —— 比 mtime
 * 靠得住，mtime 会因为复制、检出、编辑器保存而乱掉。
 *
 * @returns `{ file, blocks }`。`file` 是快照文件名（不含 `.md`）；读不到时是 `undefined`。
 */
export function readTodos() {
  let names = []
  try {
    names = readdirSync(todosRoot())
  } catch {
    return { file: undefined, blocks: [] }
  }

  const snapshots = names
    .filter(name => name.toLowerCase().endsWith('.md'))
    .filter(name => name.toLowerCase() !== 'readme.md')
    // 纯码点序倒排，不用 localeCompare：这里比的是文件名，不想让本地化排序规则插手。
    .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
  if (snapshots.length === 0) return { file: undefined, blocks: [] }

  const name = snapshots[0]
  let text
  try {
    text = readFileSync(join(todosRoot(), name), 'utf8')
  } catch {
    // 目录列得出来、文件读不了（被占用之类）：报文件名，块列表空着。
    return { file: name.replace(/\.md$/i, ''), blocks: [] }
  }

  return { file: name.replace(/\.md$/i, ''), blocks: extractBlocks(text) }
}

// ---------------------------------------------------------------- 各段渲染
//
// 每段一个函数，只吃自己需要的东西。共同约定：返回字符串，永远是可用的一段，
// 从不返回空串、从不抛 —— 空的情形在函数里就说清楚是哪一种空。

/** 槽的值可能是对象，也可能是随手写的字符串。两种都认，认不出就原样吐出来。 */
function slotValue(record) {
  return record === undefined ? undefined : record.value
}

/**
 * 从对象值里取一个字段，转成一行文本。
 * @param value - 槽的值。
 * @param key - 字段名。
 * @param fallback - 取不到时写什么。
 */
function field(value, key, fallback = '未记') {
  if (value === null || typeof value !== 'object') return fallback
  const v = value[key]
  if (v === undefined || v === null || v === '') return fallback
  // 空数组 join 出来是空串，会绕过上面那行兜底、在句子中间留个洞。
  if (Array.isArray(v)) return v.length > 0 ? v.map(item => String(item)).join('、') : fallback
  return String(v)
}

/**
 * 五个语义槽认的字段名。
 *
 * **这张表只写一处**：渲染兜底（本文件）、写入提示（`tools.mjs`）和自检（`reg_check`）
 * 都从这里取。各写一套的话，迟早出现「写的时候认这个、读的时候认那个」，
 * 而那种错会安静地躺到下一次有人翻简报才发现。
 */
export const SLOT_SHAPES = {
  焦点: ['task', 'todo', 'next'],
  现场: ['task', 'stop', 'resume'],
  规矩: ['rule'],
  卡住: ['why', 'since'],
  坑: ['what', 'fix'],
}

/**
 * 值是个非空对象、但约好的字段一个都没命中时，说清「认不出什么、实际有哪些键」。
 *
 * 返回 `undefined` 表示没有可抱怨的：要么不是对象，要么命中了至少一个字段。
 * 为什么要它：槽里有值、却渲染成「未记」或「空的」，比报错还坏 ——
 * 报错至少有人去看，而「未记」会被当成「当时没写」。
 *
 * @param value - 槽的值。
 * @param keys - 这个槽认的字段名。
 * @returns 一句提示，或 undefined。
 */
export function shapeHint(value, keys) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (keys.some(key => value[key] !== undefined)) return undefined
  const actual = Object.keys(value)
  if (actual.length === 0) return undefined
  const shown = actual.slice(0, 4).join('/')
  return `形状认不出（认 ${keys.join('/')}，实际键：${shown}${actual.length > 4 ? '…' : ''}）`
}

/** 「记忆」段。 */
function memoryLine(memory, mode) {
  const days = Array.isArray(memory?.days) ? memory.days : []
  const sentences = []
  let budget = mode === 0 ? MEMORY_LIMIT : 2
  if (mode >= 2) budget = 0

  if (budget === 0 && sentences.length === 0) {
    const total = days.reduce((sum, day) => sum + day.lines.length, 0)
    if (total === 0) return `记忆：无（memory/recent 里最近几天没有记事）`
    return `记忆：${total} 句（已折叠，明细去读 memory/recent）`
  }

  // 名额按天分：**先保证每天都露一句**，剩下的再按天序补满。
  //
  // 原来是「从今天开始填，填满为止」，于是最近一天记事一多，昨天和前天的就一句都进不来
  // —— 读三天、实际只看得到一天。简报要回答的是「这两天在忙什么」，不是「今天最忙的那件」。
  const quota = []
  let left = budget
  for (const day of days) {
    const take = left > 0 && day.lines.length > 0 ? 1 : 0
    quota.push(take)
    left -= take
  }
  for (const [index, day] of days.entries()) {
    const take = Math.min(day.lines.length - quota[index], left)
    if (take > 0) {
      quota[index] += take
      left -= take
    }
  }

  for (const [index, day] of days.entries()) {
    const label = day.date.slice(5)
    const used = []
    for (const line of day.lines) {
      if (used.length >= quota[index]) break
      const text = condense(line)
      if (text.length > 0) used.push(text)
    }
    // 每天的第一句带日期，同一天后面的只写内容 —— 样例就是这么排的，省字。
    for (const [position, text] of used.entries()) {
      sentences.push({ date: day.date, text: position === 0 ? `${label} ${text}` : text })
    }
  }

  if (sentences.length === 0) {
    const files = Array.isArray(memory?.files) ? memory.files : []
    // 路径写相对形式：简报是给人看的，知道「去 memory/recent 翻」就够了，不必占掉半行。
    return files.length === 0
      ? '记忆：无（memory/recent 里没有最近几天的文件）'
      : '记忆：无（有文件，但没有 `-` 开头的记事）'
  }

  // 天与天之间用「；」，同一天内用「/」。
  let text = ''
  let lastDate
  for (const sentence of sentences) {
    if (lastDate === undefined) text = sentence.text
    else if (lastDate === sentence.date) text += ` / ${sentence.text}`
    else text += `；${sentence.text}`
    lastDate = sentence.date
  }
  return `记忆：${text}`
}

/** 「大栈」段。 */
function todosLine(todos, mode) {
  const file = todos?.file
  if (typeof file !== 'string' || file.length === 0) {
    return '大栈：无（todos/ 里没有快照）'
  }
  const blocks = Array.isArray(todos.blocks) ? todos.blocks : []
  // 三种情况分开写，别用「或」把它们糊成一句 —— 读的时候要能一眼对上「什么条件出什么」。
  if (blocks.length === 0) {
    // 没认出块标题多半不是压缩造成的，得说清，否则看着像是我漏了。
    return mode === 0 ? `大栈：${file} —— 快照里没认出块标题` : `大栈：${file}`
  }
  // 压缩时只报快照名：块列表是「有没有大活在跑」的细节，名字本身够用来判断。
  if (mode >= 1) return `大栈：${file}`
  return `大栈：${file} —— ${blocks.join('、')}`
}

/** 「小栈」段。 */
function stackLine(stack, mode) {
  const frames = Array.isArray(stack?.frames) ? stack.frames : []
  // 读不出来的帧不能悄悄消失：层数会变小，而「少了一层」比「多一行提示」难发现。
  const broken = Number.isInteger(stack?.broken) && stack.broken > 0
    ? `（另有 ${stack.broken} 帧读不出来）`
    : ''
  // 同名帧是「有人绕过工具层直接写文件」的信号，不提示就永远查不出来。
  const dupe = Number.isInteger(stack?.duplicated) && stack.duplicated > 0
    ? `（${stack.duplicated} 帧同名）`
    : ''
  if (frames.length === 0) return `小栈：0 层${broken}${dupe}`
  if (mode >= 1) return `小栈：${frames.length} 层${broken}${dupe}`
  const top = frames[0]
  const what = typeof top?.what === 'string' ? top.what : '没写内容'
  return `小栈：${frames.length} 层（顶帧：${clip(what, 60)}）${broken}${dupe}`
}

/** 「焦点」段：不可压的那几段之一，压缩模式下一个字不动。 */
function focusLine(registers, sessionId, now) {
  const namedCount = activeNamedCount(registers.named ?? {}, now)
  const namedTail = namedCount > 0 ? ` ｜ 命名槽 ${namedCount} 个` : ''
  // 焦点被另一个会话也写过 —— 别让它的字看着像自己刚写的。
  // `otherWriter` 存的是写者会话 id，跟当前会话相同时不用提示。
  const otherTail = registers.otherWriter === undefined || registers.otherWriter === sessionId
    ? ''
    : `（最后是 ${shortSession(registers.otherWriter)} 写的）`

  const record = registers.slots?.['焦点']
  if (record === undefined) {
    return `焦点：无焦点（state/registers 里没有焦点记录）${otherTail}${namedTail}`
  }

  const value = slotValue(record)

  // 焦点截断到 200 字。这不叫「压缩」—— 一个字都没丢，只是折叠显示，
  // 全文用 `reg_get 焦点` 一条命令就能捞回来。不截的话，一个写满的
  // 焦点能把整份简报的宽度预算吃光。
  const core = renderFocusCore(value)
  const shown = core.length > focusLimit
    ? `${core.slice(0, focusLimit)}…（共 ${core.length} 字，reg_get 焦点 看全）`
    : core

  const when = agoText(record.ts, now) ?? '时间不明'
  const who = record.by === undefined
    ? undefined
    : record.by === sessionId ? '本人' : shortSession(record.by)
  // 过期时不重复写两遍「12 分钟前」，合成一个括号，语义还是规格要的那个。
  const tail = isExpired(record, now)
    ? `（已过期，${when}${who === undefined ? '' : `，${who}`}）`
    : `（${when}${who === undefined ? '' : `，${who}`}）`

  return `焦点：${shown}${tail}${otherTail}${namedTail}`
}

/**
 * 把焦点的值排成一段正文：字符串原样，对象取 `task` / `todo` / `next` 三段。
 *
 * 单独拎出来，是因为它要处理三种值形状（字符串、对象、别的），塞在 `focusLine`
 * 里会把「正文拼什么」和「怎么带时间戳、怎么标过期」两件事混成一团。
 *
 * @param value - 槽的值。
 * @returns 不带时间戳、不带命名槽后缀的正文。
 */
function renderFocusCore(value) {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return String(value ?? '（焦点是空的）')

  const bits = []
  // 空串跟「没写」是一回事 —— `field()` 里就是按这个口径定的，这里不能另立标准，
  // 否则 `{task: ''}` 会渲染成「焦点：（刚刚）」，冒号后面直接接时间。
  const task = field(value, 'task', '')
  const todo = field(value, 'todo', '')
  const next = field(value, 'next', '')
  if (task !== '') bits.push(task)
  if (todo !== '') bits.push(`对应 ${todo}`)
  if (next !== '') bits.push(`下一步「${next}」`)
  if (bits.length > 0) return bits.join(' · ')
  return shapeHint(value, SLOT_SHAPES.焦点) ?? '（焦点是空的）'
}

/** 「现场」段。 */
function sceneLine(registers, now) {
  const record = registers.slots?.['现场']
  if (record === undefined) return '现场：无（没有被打断的现场）'
  const value = slotValue(record)
  if (typeof value !== 'object' || value === null) {
    return `现场：${clip(String(value), 120)}`
  }
  // 只报模板里那三项。`done` 虽然存在现场里，但简报是「要不要接手」的判断依据，
  // 不是进度报告 —— 多一项就把这行撑长了，还得让「停因 / 恢复」往后挤。
  // 现场过期仍显示，但要让人知道「可能已经不作数」。
  const stale = isExpired(record, now)
    ? `（已过期，${agoText(record.ts, now) ?? '时间不明'}）`
    : ''
  // 三段全落空时要说清是「认不出」还是「真没写」—— 这一段的全部意义就是让下一个会话
  // 判断要不要接手，写「未记」等于告诉它「没有断点」。
  const hint = shapeHint(value, SLOT_SHAPES.现场)
  const core = `现场：${field(value, 'task')} · 停因 ${field(value, 'stop')} · 恢复 ${field(value, 'resume')}`
  return `${core}${hint === undefined ? '' : `（${hint}）`}${stale}`
}

/** 「规矩」段。 */
function ruleLine(registers, now) {
  const record = registers.slots?.['规矩']
  if (record === undefined) return '规矩：无（这一轮没立临时规矩）'
  const value = slotValue(record)
  const rule = typeof value === 'string' ? value : field(value, 'rule')
  const hint = typeof value === 'string' ? undefined : shapeHint(value, SLOT_SHAPES.规矩)
  // 「未记（无期限）」是最糟的组合：内容没了，还顺带宣称一条永久生效的空规矩。
  const shown = hint === undefined ? rule : `${rule}（${hint}）`
  if (isExpired(record, now)) return `规矩：${shown}（已失效）`
  // **只认 `exp`，不看 `value.until`** —— `until` 是给人看的语义（可能是「本轮结束」
  // 这种解析不了的字面量），`exp` 才是读侧统一的过期判据。
  // 先认 until 的话，字面量会解析成 undefined，明明写了 24 小时却显示「无期限」。
  const ahead = aheadText(record.exp, now)
  return ahead === undefined
    ? `规矩：${shown}（无期限）`
    : `规矩：${shown}（${ahead}失效）`
}

/** 「卡住」段。 */
function stuckLine(registers, now) {
  const record = registers.slots?.['卡住']
  if (record === undefined) return '卡住：无（没有卡着的事）'
  const value = slotValue(record)
  if (typeof value !== 'object' || value === null) {
    return `卡住：${clip(String(value), 120)}`
  }
  // `since` 是写入时自己写的一句话，可能是「2026-11-29 17:10」这种好解析的，也可能不是；
  // 解析不了就退回记录时间 —— 有个大致时点，比不写强。
  const since = agoText(value.since, now) ?? agoText(record.ts, now)
  const tail = since === undefined ? '' : `（等 ${since}起）`
  // 时间轴能兜底、内容兜不了 —— 只剩「未记」时，读的人会以为「有件事卡着但没写清」。
  const hint = shapeHint(value, SLOT_SHAPES.卡住)
  return `卡住：${field(value, 'why')}${hint === undefined ? '' : `（${hint}）`}${tail}`
}

/** 「队列」段。条数不可压，只有极度过长时才折叠明细。 */
function queueLine(queue, now, mode) {
  const pending = Array.isArray(queue?.pending) ? queue.pending : []
  const taken = Array.isArray(queue?.taken) ? queue.taken : []
  const count = pending.length

  // 两种提醒都挂在行尾，不另起一行 —— 一旦多一行，「九段十行」的形状就保不住了。
  const hints = []
  const staleTaken = taken.filter(entry => (entry?.ageMs ?? 0) > takenStaleMs()).length
  if (staleTaken > 0) hints.push(`认领超 ${staleTakenHours()} 小时 ${staleTaken} 条`)
  if (count > QUEUE_WARN_COUNT) hints.push(`积压 ${count} 条，该清一批了`)
  const tail = hints.length === 0 ? '' : ` ｜ ${hints.join(' ｜ ')}`

  if (count === 0) return `队列：0 条${tail}`
  if (mode >= 2) {
    // 折叠到最简也得留最老那条的标题：「有 20 条」和「最老那条是这个」信息量差很远。
    const oldest = pending[0]
    const title = clip(oldest?.title ?? '没写标题', QUEUE_TITLE_CHARS)
    return `队列：${count} 条（最老：${title}）${tail}`
  }

  const oldest = pending[0]
  const title = clip(oldest?.title ?? '没写标题', QUEUE_TITLE_CHARS)
  // `ageMs` 本来就是 `now - ts` 算出来的，再拿它兜一次底跟第一项完全等价，纯冗余。
  const age = agoText(oldest?.ts, now) ?? '不知道多久'
  return `队列：${count} 条（最老 ${age}：${title}）${tail}`
}

/** 「警示」段：坑的内容。 */
function warnLine(registers, mode) {
  // 读不出来的寄存器记录不能假装不存在：它们本该是某条坑、某个焦点，
  // 现在既不在简报里、也不在任何一行提示里 —— 那才是最难发现的那种漏。
  const brokenTail = Number.isInteger(registers.broken) && registers.broken > 0
    ? `；另有 ${registers.broken} 条记录读不出来`
    : ''
  return warnBody(registers, mode) + brokenTail
}

/** `warnLine` 的主体，只管坑本身。 */
function warnBody(registers, mode) {
  const record = registers.slots?.['坑']
  // 坑 过期由 store 直接过滤掉了，走不到这里；这里是「没有坑」和「坑被清空」两种情况。
  if (record === undefined) return '警示：无（没有记着的坑）'

  const value = slotValue(record)
  const entries = Array.isArray(value) ? value : [value]
  const limit = mode === 0 ? WARN_LIMIT : mode === 1 ? 3 : 0

  const rendered = []
  for (const entry of entries) {
    if (typeof entry === 'string') {
      rendered.push(clip(entry, 60))
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const what = entry.what === undefined ? undefined : String(entry.what)
    const fix = entry.fix === undefined ? undefined : String(entry.fix)
    if (what === undefined && fix === undefined) continue
    rendered.push(what === undefined ? clip(fix, 60) : fix === undefined ? clip(what, 60) : `${clip(what, 40)} → ${clip(fix, 40)}`)
    // 最多看 6 条就停：再多也不显示，把几百条全渲染一遍纯属浪费。
    // （原来写的是 `Math.max(limit, WARN_LIMIT)`，而 limit 最大就是 WARN_LIMIT，恒等于 6 —— 读不出意图。）
    if (rendered.length >= WARN_LIMIT) break
  }

  if (rendered.length === 0) {
    // 有值却一条都渲染不出来：说成「没有坑」就是骗人 —— 踩过的坑会静默失效，
    // 重犯的成本全算在使用它的人头上。
    const shape = Array.isArray(value) ? value : value === null ? [] : [value]
    if (shape.length > 0) {
      const sample = shape.find(entry => entry !== null && typeof entry === 'object')
      const hint = sample === undefined ? undefined : shapeHint(sample, SLOT_SHAPES.坑)
      return `警示：${shape.length} 条（${hint ?? '形状认不出'}，reg_get 坑 看原文）`
    }
    return '警示：无（坑是空的）'
  }
  // 折叠时报 entries.length 而不是 rendered.length：循环有上限，数数得数原件。
  if (limit === 0) return `警示：${entries.length} 条（已折叠，明细调 reg_get 看）`
  return `警示：${rendered.slice(0, limit).join('；')}`
}

// ---------------------------------------------------------------- 组装

/** 九段的渲染顺序就是简报的顺序，改这里等于改简报。 */
const SECTION_ORDER = ['记忆', '大栈', '小栈', '焦点', '现场', '规矩', '卡住', '队列', '警示']

/**
 * 按压缩等级组装行。
 *
 * @param ctx - 归一化后的输入。
 * @param level - 0 全文；1 压缩可压段；2 折叠成指针。
 * @returns `{ lines, notes }`，`notes` 见 {@link collectNotes}。
 */
function buildLines(ctx, level) {
  const { registers, queue, stack, memory, todos, sessionId, now } = ctx

  const lines = {
    记忆: memoryLine(memory, level),
    大栈: todosLine(todos, level),
    小栈: stackLine(stack, level),
    焦点: focusLine(registers, sessionId, now),
    现场: sceneLine(registers, now),
    规矩: ruleLine(registers, now),
    卡住: stuckLine(registers, now),
    队列: queueLine(queue, now, level),
    警示: warnLine(registers, level),
  }

  return {
    lines: [ctx.header, ...SECTION_ORDER.map(name => lines[name])],
    notes: collectNotes(ctx, level),
  }
}

/**
 * 这一档压掉了什么，只记**真的变了**的项。
 *
 * 跟渲染分开写，是因为它们回答两个不同的问题：`buildLines` 答「显示成什么样」，
 * 这里答「为了显示成那样，少了什么」。后者必须诚实 —— 没压就别写，
 * 否则那行提示本身变成噪音，读的人还要花力气判断哪句是真的。
 *
 * @param ctx - 归一化后的输入。
 * @param level - 压缩档位；0 直接返回空数组。
 * @returns 说明短语数组。
 */
function collectNotes(ctx, level) {
  if (level < 1) return []

  const { registers, queue, stack, memory, todos } = ctx
  const notes = []
  const totalMemory = (memory?.days ?? []).reduce((sum, day) => sum + day.lines.length, 0)
  const blocks = Array.isArray(todos?.blocks) ? todos.blocks : []
  const frames = Array.isArray(stack?.frames) ? stack.frames : []
  // 警示的条数跟 `warnLine` 用同一个口径算 —— 两处各写一套的话，迟早会出现
  // 「提示说压了 6 条、实际显示 4 条」这种自相矛盾。
  // 跟 `warnLine` 用同一个口径：`null` 和空数组都不算「有坑」，
  // 否则压缩档位下会出现「警示 1 条折叠」而警示段本身写着「无」这种自相矛盾。
  const warnValue = slotValue(registers.slots?.['坑'])
  const warnCount = warnValue === null || warnValue === undefined
    ? 0
    : Array.isArray(warnValue) ? warnValue.length : 1

  // 第二层是「折叠成指针」，跟第一层的「少显示几条」不是一回事，措辞要分开写，
  // 否则会出现「警示 6→3 条」和「警示：6 条（已折叠）」并存的怪话。
  if (level >= 2) {
    if (totalMemory > 0) notes.push(`记忆 ${totalMemory} 句折叠`)
    if (blocks.length > 0) notes.push('大栈 只报快照名')
    if (frames.length > 0) notes.push('小栈 只报层数')
    if (warnCount > 0) notes.push(`警示 ${warnCount} 条折叠`)
    if ((queue?.pending?.length ?? 0) > 0) notes.push('队列 明细折叠')
  } else {
    if (totalMemory > 2) notes.push(`记忆 ${Math.min(MEMORY_LIMIT, totalMemory)}→2 句`)
    if (blocks.length > 0) notes.push('大栈 块列表→只报快照名')
    if (frames.length > 0) notes.push('小栈 顶帧→只报层数')
    if (warnCount > 3) notes.push(`警示 ${Math.min(WARN_LIMIT, warnCount)}→3 条`)
  }
  return notes
}

/**
 * 主入口：把读到的状态渲染成简报。
 *
 * 输入都从外面给，这个函数自己不读盘 —— 除了两个导出函数，渲染层是纯的，方便自测。
 *
 * @param input.sessionId - 会话 id。
 * @param input.registers - `readRegisters()` 的返回值。
 * @param input.queue - `{ pending, taken }`，各自是 `readQueueState` 的结果里的 `entries`。
 * @param input.stack - `readStack(sessionId)` 的返回值。
 * @param input.memory - `readMemoryRecent()` 的返回值。
 * @param input.todos - `readTodos()` 的返回值。
 * @param input.now - 当前时刻，默认现在。
 * @returns 简报正文，段与段之间用换行分隔；不含结尾换行。
 */
export function renderBrief(input = {}) {
  try {
    return composeBrief(input)
  } catch (error) {
    // 兜到底：index.mjs 还包了一层，但这里也不允许漏出去。
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    let head = '【开机简报】'
    try {
      const now = input?.now instanceof Date ? input.now : new Date()
      head = `【开机简报】${stamp(now)} · 本会话 ${shortSession(input?.sessionId)}`
    } catch {
      // 连第一行都拼不出来就算了，宁可少字也不要抛。
    }
    return `${head}\n记忆：无（简报渲染失败：${clip(detail, 120)}）`
  }
}

/** 真正干活的那一层，跟 `renderBrief` 分开，是为了让兜底 catch 只包一处。 */
function composeBrief(input) {
  const now = input?.now instanceof Date ? input.now : new Date()
  const sessionId = String(input?.sessionId ?? '')

  const ctx = {
    now,
    sessionId,
    header: `【开机简报】${stamp(now)} · 本会话 ${shortSession(sessionId)}`,
    // 下面几条都是「缺了就补个空壳」：少传一个字段不该让整份简报崩掉。
    registers: {
      slots: {},
      named: {},
      expired: new Set(),
      broken: 0,
      otherWriter: undefined,
      ...(input?.registers ?? {}),
    },
    queue: {
      pending: [],
      taken: [],
      ...(input?.queue ?? {}),
    },
    stack: { frames: [], duplicated: 0, ...(input?.stack ?? {}) },
    memory: { days: [], files: [], ...(input?.memory ?? {}) },
    todos: { file: undefined, blocks: [], ...(input?.todos ?? {}) },
  }

  const full = buildLines(ctx, 0)
  if (estimateRows(full.lines) <= rowsTarget) return full.lines.join('\n')

  // 29–40 行：只压可压段。
  let built = buildLines(ctx, 1)
  if (estimateRows(built.lines) > rowsHard) {
    // 压完还超：继续折叠，但绝不硬截断 —— 截断砍掉的往往是「焦点」那几行。
    built = buildLines(ctx, 2)
  }

  const lines = [...built.lines]
  if (built.notes.length > 0) lines.push(`⚠ 已压缩：${built.notes.join('、')}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------- 指纹

/**
 * 记事的指纹：按日期查 mtime 和大小。
 *
 * 为什么不拿渲染结果比：简报里全是时间和「几分钟前」，一秒后就变，比对等于永远判定「变了」。
 * 所以只比「会不会改变简报内容」的东西。
 *
 * @param memory - `readMemoryRecent()` 的返回值。
 * @returns 稳定字符串。
 */
function memoryStamp(memory) {
  const days = Array.isArray(memory?.days) ? memory.days : []
  const parts = []
  for (const day of days) {
    try {
      const info = statSync(join(memoryRoot(), `${day.date}.md`))
      parts.push(`${day.date}@${info.mtimeMs}:${info.size}`)
    } catch {
      parts.push(`${day.date}@-`)
    }
  }
  return parts.length > 0 ? parts.join(',') : 'none'
}

/**
 * 把渲染层的结构化状态，换算成 `store.fingerprint()` 要的那几项。
 *
 * **为什么需要这一层**：`renderBrief` 要的是结构化数据（好排成九段文字），而
 * `fingerprint()` 只想要一串能代表状态的字符串（好比出「变没变」）。两边入参形状不同，
 * 换算集中在这一点，调用方一次 `collectState()` 出数据、两边各取自己那份。
 *
 * **特别注意 `memory` 和 `todos` 这两个位置**：这里给的是**指纹串**（文件名 + mtime、
 * 快照名），不是渲染层那份结构化数据。名字一样、东西不一样，光看签名看不出来，所以写在这儿 ——
 * 一个没参与过的人读到这一跳会停，原因就在这。
 *
 * @param input - 跟 `renderBrief` 同形状；缺的字段会现读。
 * @param overrides.memory - 直接指定记事的指纹串，测试用。
 * @param overrides.todos - 直接指定快照名，测试用。
 * @returns 可以直接丢给 `store.fingerprint()` 的对象。
 */
export function collectFingerprintParts(input = {}, overrides = {}) {
  const registers = input?.registers ?? { slots: {}, named: {}, expired: new Set() }
  const queue = input?.queue ?? { pending: [], taken: [] }
  const stack = input?.stack ?? { frames: [], duplicated: 0 }

  const memory = overrides.memory
    ?? memoryStamp(input?.memory ?? readMemoryRecent())
  const todos = overrides.todos
    ?? input?.todos?.file
    ?? readTodos().file
    ?? 'none'

  return {
    registers,
    queue: { pending: queue.pending ?? [], taken: queue.taken ?? [] },
    stack: { frames: stack.frames ?? [], duplicated: stack.duplicated ?? 0 },
    memory,
    todos,
  }
}
