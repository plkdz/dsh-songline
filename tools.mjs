/**
 * 寄存器组 · 写侧：九个模型工具。
 *
 * 设计说明见 README 的「九个工具」与「数据放在哪」两节。
 *
 * 这个文件只做三件事：把参数翻成对 `store.mjs` 的调用、把调用结果整理成模型能读的结构、
 * 守住设计里「机器能查」的那几条规矩。文件层的并发规则（一写一文件、临时文件 + rename）
 * 全在 `store.mjs`，这边不重复实现。
 *
 * 怎么接进 DSH（两种，二选一，别都做，否则工具会重复注册）：
 * 1. `index.mjs` 里 `import { registerRegisters } from './tools.mjs'`，在它的 `apply` 里调一次
 *    `registerRegisters(ctx)`；顺手把 `'tools'` 加进 `index.mjs` 的 `inject`。
 * 2. 直接在 `cordis.patch.yml` 里把这个文件当插件挂 —— 它自己导出了 `name` / `inject` / `apply`。
 *
 * 工具定义不引 DSH 的 `defineTool`：外置 bundle 从 profile 之外加载，解析不到裸包名。
 * 这里自己把规格编译成标准 JSON Schema（见下面的 `compileSchema`），交给 `ctx.tools.register`。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
  NAMED_CAP,
  NAMED_PREFIX,
  QUEUE_STATES,
  SLOTS,
  getStateRoot,
  activeNamedCount,
  addQueueEntry,
  completeQueueEntry,
  isExpired,
  listFiles,
  localIso,
  popStack,
  pushStack,
  readQueueState,
  readRegisters,
  readStack,
  releaseQueueEntry,
  scanPrunableStacks,
  takeQueueEntry,
  writeRegister,
} from './store.mjs'

import { SLOT_SHAPES, estimateRows, getWorkspaceRoot, renderBrief, shapeHint } from './brief.mjs'

/** Cordis 插件名，loader 诊断里用。 */
export const name = 'songline-tools'

/** 工具服务由 dsh-tools 提供；声明依赖，缺它就别启动。 */
export const inject = ['tools']

/**
 * 大栈快照目录（只读它来核对 `现场` 的引用，不往这儿写）。
 *
 * 跟着简报的数据源根走：两边必须是同一个工作区，否则「核出来存在」和「人看到的不一样」。
 * @returns 目录路径；没有工作区根时返回空串，引用检查直接跳过。
 */
function todosDir() {
  const root = getWorkspaceRoot()
  return root.length === 0 ? '' : join(root, 'todos')
}

/** 简报和清单里长文的软截断长度。 */
const CLIP_TITLE = 60
const CLIP_DETAIL = 300

/** 单槽读回时那一句话里的值上限（字）。超过就得提示「detail: true 看全文」。 */
const CLIP_SUMMARY = 120

/** 月目录长这样；`archive/` 之类不参与寄存器检查。 */
const MONTH_DIR = /^\d{4}-\d{2}$/

// ---------------------------------------------------------------- 小工具

/**
 * 是不是一个普通对象（数组和 null 都不算）。
 * @param value - 待判的值。
 * @returns 是否普通对象。
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 会话 id：`exec.agent.session.id`（跟 `tool-todo` 里 `exec.agent.session.append` 是同一个对象）。
 *
 * 不从环境变量读 —— 多会话并发时会串。拿不到就抛错，绝不写进一个「不知道属于谁」的目录。
 * @param exec - 工具执行上下文。
 * @returns 会话 id。
 */
function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id
  if (typeof id !== 'string' || id.length === 0) {
    throw new Error('这个工具有写侧动作，需要所属会话；exec.agent.session.id 拿不到，拒绝执行')
  }
  return id
}

/**
 * 拿得到会话 id 就给，拿不到给 `undefined` —— 只给「有别的来源可以顶替」的场合用。
 * @param exec - 工具执行上下文。
 * @returns 会话 id 或 `undefined`。
 */
function maybeSessionId(exec) {
  const id = exec?.agent?.session?.id
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * 槽名校验：五个语义槽之一，或 `v:` 开头的命名槽（`reg_get` 还认 `队列`）。
 * @param slot - 模型给的槽名。
 * @param allowQueue - 是否接受 `队列` 这个伪槽（只有 reg_get 需要）。
 */
function assertSlotName(slot, allowQueue) {
  if (typeof slot !== 'string' || slot.length === 0) throw new Error('slot 必须是非空字符串')
  if (SLOTS.includes(slot)) return
  if (slot.startsWith(NAMED_PREFIX) && slot.length > NAMED_PREFIX.length) return
  if (allowQueue && slot === '队列') return
  const named = `${NAMED_PREFIX}开头的命名槽`
  throw new Error(`不认识的槽 ${JSON.stringify(slot)}：只能是 ${SLOTS.join(' / ')}，或者${named}${allowQueue ? '，或者 队列' : ''}`)
}

/**
 * 截一段长文。
 * @param text - 原文。
 * @param limit - 上限字数。
 * @returns 原样或截断后加省略号。
 */
function clip(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`
}

/**
 * 深截断一个槽值：`detail` 没开的时候，长字符串只留开头。
 * @param value - 槽值（任意 JSON）。
 * @param expand - 是否展开全文。
 * @returns 可以进输出的副本。
 */
function clipDeep(value, expand) {
  if (expand) return value
  if (typeof value === 'string') return clip(value, CLIP_DETAIL)
  if (Array.isArray(value)) return value.map(item => clipDeep(item, expand))
  if (isObject(value)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = clipDeep(item, expand)
    return out
  }
  return value
}

/**
 * ISO 时间压成「2026-11-29 19:05」，只给模型看。
 * @param iso - ISO 字符串。
 * @returns 压缩后的时间；不是字符串就给空串。
 */
function when(iso) {
  if (typeof iso !== 'string' || iso.length < 16) return ''
  return iso.slice(0, 16).replace('T', ' ')
}

/**
 * 把一段值压成一句话（render 用）。
 * @param value - 任意槽值。
 * @returns 一段短文本。
 */
function summarize(value, limit = CLIP_SUMMARY) {
  if (value === undefined) return '（无值）'
  // `JSON.stringify` 对函数、Symbol 会返回 undefined，所以下一步不能假定一定拿到字符串。
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return clip(typeof text === 'string' ? text : String(value), limit)
}

/**
 * 刚写的文件读回来。`exp` 是 `store.mjs` 算的 —— 这边不另算一份，免得两处规则漂移。
 * @param path - 文件路径。
 * @returns 解析出来的记录，或 `undefined`。
 */
function readRecord(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 列子目录名；目录不存在就是空数组。
 *
 * 只留这一个是因为它跟「列文件」不是同一件事：自检要扫**所有**月份目录，
 * 而 `store.listFiles` 只管列文件。列文件那份已经合并到 `store` 里了。
 *
 * @param dir - 目录。
 * @returns 子目录名列表。
 */
function listDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
}

// ---------------------------------------------------------------- 工具定义

/**
 * 把工具规格编译成注册表要的 JSON Schema 节点。
 *
 * 规格就是本文件下面 `recordOf` / `need` / `opt` 那种写法：`required: true` 标在属性上，
 * `type: 'json'` 表示「任意 JSON」。这里翻成标准 JSON Schema —— `required` 提到对象级的
 * 数组，`json` 去掉 `type`（无约束就是任意值）。
 *
 * 为什么自己写而不用 DSH 的 `defineTool`：外置 bundle 从 profile 之外加载，解析不到
 * `@deepseek-ai/*` 这类裸包名；官方示例 dsh-think-zh 同样刻意零 import。
 */
const SCHEMA_ANNOTATIONS = ['description', 'title', 'default', 'examples']

/**
 * 规格节点 → 标准 JSON Schema 节点。
 * @param spec - 规格节点。
 * @returns 标准 JSON Schema 节点。
 */
function compileSchema(spec) {
  if (spec === undefined) return {}
  const node = {}
  if (spec.type === 'object') {
    node.type = 'object'
    node.additionalProperties = spec.additionalProperties === true
    const properties = {}
    const required = []
    for (const [name, child] of Object.entries(spec.properties ?? {})) {
      properties[name] = compileSchema(child)
      if (child !== null && typeof child === 'object' && child.required === true) required.push(name)
    }
    if (Object.keys(properties).length > 0) node.properties = properties
    if (required.length > 0) node.required = required
  } else if (spec.type === 'array') {
    node.type = 'array'
    if (spec.items !== undefined) node.items = compileSchema(spec.items)
  } else if (spec.type !== undefined && spec.type !== 'json') {
    node.type = spec.type
  }
  if (spec.oneOf !== undefined) node.oneOf = spec.oneOf.map(compileSchema)
  if (spec.enum !== undefined) node.enum = spec.enum
  if (spec.const !== undefined) node.const = spec.const
  for (const key of SCHEMA_ANNOTATIONS) {
    if (spec[key] !== undefined) node[key] = spec[key]
  }
  return node
}

/**
 * 把工具参数表编译成 `{ type: 'object', properties, required, additionalProperties: false }`。
 *
 * `parameters` 写的是「隐式属性表」——`{ slot: need(...), detail: opt(...) }`，不在外面
 * 再包一层 `{ type: 'object', properties }`，跟 DSH 的 `defineTool` 入口形状一致。
 *
 * @param spec - 属性表。
 * @returns 标准 JSON Schema 对象节点。
 */
function compileParameters(spec) {
  const properties = {}
  const required = []
  for (const [name, child] of Object.entries(spec ?? {})) {
    properties[name] = compileSchema(child)
    if (child !== null && typeof child === 'object' && child.required === true) required.push(name)
  }
  const node = { type: 'object', additionalProperties: false, properties }
  if (required.length > 0) node.required = required
  return node
}

/**
 * 校验一个值对不对得上规格里的类型。
 * @param spec - 属性规格（`{ type, items, enum, … }`）。
 * @param value - 模型给的值。
 * @param path - 出错时怎么称呼这个位置。
 * @returns 问题描述，或 `undefined`。
 */
function checkType(spec, value, path) {
  if (value === undefined) return undefined
  const type = spec?.type
  if (type === undefined || type === 'json') return undefined
  if (spec.enum !== undefined && !spec.enum.includes(value)) {
    return `${path} 只能是 ${spec.enum.map(item => JSON.stringify(item)).join(' / ')}`
  }
  if (type === 'string') return typeof value === 'string' ? undefined : `${path} 要是字符串`
  if (type === 'boolean') return typeof value === 'boolean' ? undefined : `${path} 要是布尔值`
  if (type === 'integer') return Number.isInteger(value) ? undefined : `${path} 要是整数`
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value) ? undefined : `${path} 要是数字`
  if (type === 'null') return value === null ? undefined : `${path} 要是 null`
  if (type === 'array') {
    if (!Array.isArray(value)) return `${path} 要是数组`
    for (let index = 0; index < value.length; index += 1) {
      const issue = checkType(spec.items ?? {}, value[index], `${path}[${index}]`)
      if (issue !== undefined) return issue
    }
    return undefined
  }
  if (type === 'object') {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? undefined
      : `${path} 要是对象`
  }
  return undefined
}

/**
 * 按参数规格校验入参。
 *
 * 为什么必须自己校验：`defineTool` 会在 execute 之前校验，这里换成了手写定义，而注册表
 * 只管调度、不校验参数 —— `reg_get` 传一个字符串 `detail` 也会原样进 execute，然后被
 * `=== true` 静默当成 false。参数错了要当场说，不能装没看见。
 *
 * @param spec - 参数规格属性表。
 * @param args - 模型给的参数。
 * @returns 问题列表；空数组表示通过。
 */
function validateArgs(spec, args) {
  if (args === undefined || args === null) return ['参数对象缺失']
  if (typeof args !== 'object' || Array.isArray(args)) return ['参数必须是对象']

  const properties = spec ?? {}
  const problems = []
  for (const [name, child] of Object.entries(properties)) {
    if (child !== null && typeof child === 'object' && child.required === true && args[name] === undefined) {
      problems.push(`缺少必填参数 ${name}`)
    }
  }
  for (const [name, value] of Object.entries(args)) {
    if (properties[name] === undefined) {
      problems.push(`不认识的参数 ${name}`)
      continue
    }
    const issue = checkType(properties[name], value, name)
    if (issue !== undefined) problems.push(issue)
  }
  return problems
}

/**
 * 组一个可直接 `ctx.tools.register()` 的工具定义。
 *
 * 参数与输出的校验交给注册表和业务函数：`parameters` 是标准 JSON Schema，框架照它校验
 * 模型给的值；本文件不再复制一份 `defineTool` 的校验逻辑。
 *
 * @param options - 名字、说明、参数规格、输出规格、渲染与执行。
 * @returns 注册表要的定义。
 */
function tool(options) {
  return {
    name: options.name,
    description: options.description,
    parameters: compileParameters(options.parameters),
    output: {
      schema: compileSchema(options.output.schema),
      render: options.output.render,
    },
    execute(args, exec) {
      const problems = validateArgs(options.parameters, args)
      if (problems.length > 0) throw new Error(`参数不合规：${problems.join('；')}`)
      return options.execute(args, exec)
    },
  }
}

// ---------------------------------------------------------------- schema 小工具

/**
 * 一个对象 schema。`additionalProperties` 必须显式写死 —— 输出校验按这个查，
 * 多一个没声明的键就会被判不合规。
 * @param properties - 属性表。
 * @param description - 可选说明。
 * @returns 对象 schema。
 */
function recordOf(properties, description) {
  const schema = { type: 'object', additionalProperties: false, properties }
  if (description !== undefined) schema.description = description
  return schema
}

/**
 * 必填属性。
 * @param spec - 类型节点。
 * @param description - 可选说明。
 * @returns 带 `required` 的属性节点。
 */
function need(spec, description) {
  const property = { ...spec, required: true }
  if (description !== undefined) property.description = description
  return property
}

/**
 * 可选属性。
 * @param spec - 类型节点。
 * @param description - 可选说明。
 * @returns 属性节点。
 */
function opt(spec, description) {
  const property = { ...spec }
  if (description !== undefined) property.description = description
  return property
}

/**
 * 队列条目视图的 schema。每次调用都新建：同一棵 schema 树里出现两次同一对象会被判成循环。
 * @returns 条目 schema。
 */
function entrySchema() {
  return recordOf({
    state: need({ type: 'string' }, 'pending / taken / done / stale / bad / archive'),
    id: opt({ type: 'string' }),
    from: opt({ type: 'string' }),
    kind: opt({ type: 'string' }),
    title: opt({ type: 'string' }),
    detail: opt({ type: 'string' }),
    ts: opt({ type: 'string' }),
    deadline: opt({ type: 'string' }),
    takenAt: opt({ type: 'string' }),
    doneAt: opt({ type: 'string' }),
  })
}

/**
 * 队列摘要的 schema。
 * @returns 摘要 schema。
 */
function queueSchema() {
  return recordOf({
    pending: need({ type: 'integer' }, '等着做的条数'),
    taken: need({ type: 'integer' }, '已认领的条数'),
    bad: need({ type: 'integer' }, '解析不了、等人看的条数'),
    stale: need({ type: 'integer' }, '7 天没动、被挪走的条数'),
    broken: need({ type: 'integer' }, '读的时候解析失败的文件数'),
    oldest: need({
      oneOf: [
        recordOf({
          id: opt({ type: 'string' }),
          title: opt({ type: 'string' }),
          ageMinutes: opt({ type: 'integer' }),
        }),
        { type: 'null' },
      ],
    }, 'pending 里最老的一条；没有积压就是 null'),
  })
}

/**
 * 一个语义槽视图的 schema。
 * @returns 槽视图 schema。
 */
function slotViewSchema() {
  return recordOf({
    slot: need({ type: 'string' }),
    found: need({ type: 'boolean' }, '有没有当前记录'),
    expired: need({ type: 'boolean' }, '最新那条是不是已经过期'),
    value: opt({ type: 'json' }),
    ts: opt({ type: 'string' }),
    by: opt({ type: 'string' }),
    exp: opt({ type: 'string' }),
  })
}

// ---------------------------------------------------------------- 视图组装

/**
 * 把寄存器记录折成槽视图。`found` 为假时只留槽名、有没有、过期没。
 * @param slot - 槽名。
 * @param registers - `readRegisters()` 的结果。
 * @param expand - 是否展开长文。
 * @returns 槽视图。
 */
function slotView(slot, registers, expand) {
  const record = SLOTS.includes(slot) ? registers.slots[slot] : registers.named[slot]
  const view = { slot, found: record !== undefined, expired: registers.expired.has(slot) }
  if (record === undefined) return view
  if (record.value !== undefined) view.value = clipDeep(record.value, expand)
  if (typeof record.ts === 'string') view.ts = record.ts
  if (typeof record.by === 'string') view.by = record.by
  if (typeof record.exp === 'string') view.exp = record.exp
  return view
}

/**
 * 队列条目折成视图：去掉内部路径，长文按 `expand` 截断。
 * @param entry - `readQueueState()` 给的条目。
 * @param state - 它所在的目录名。
 * @param expand - 是否展开全文。
 * @returns 条目视图。
 */
function entryView(entry, state, expand) {
  const view = { state }
  for (const key of ['id', 'from', 'kind', 'title', 'detail', 'ts', 'deadline', 'takenAt', 'doneAt']) {
    const raw = entry[key]
    if (typeof raw !== 'string') continue
    if (key === 'title') view[key] = expand ? raw : clip(raw, CLIP_TITLE)
    else if (key === 'detail') view[key] = expand ? raw : clip(raw, CLIP_DETAIL)
    else view[key] = raw
  }
  return view
}

/**
 * 队列的概览：各状态条数 + 最老一条。
 * @returns 队列摘要。
 */
function queueSummary() {
  const pending = readQueueState('pending')
  const taken = readQueueState('taken')
  const bad = readQueueState('bad')
  const stale = readQueueState('stale')
  const oldest = pending.entries[0]
  return {
    pending: pending.entries.length,
    taken: taken.entries.length,
    bad: bad.entries.length,
    stale: stale.entries.length,
    broken: pending.broken + taken.broken + bad.broken + stale.broken,
    oldest: oldest === undefined ? null : {
      ...(typeof oldest.id === 'string' ? { id: oldest.id } : {}),
      ...(typeof oldest.title === 'string' ? { title: clip(oldest.title, CLIP_TITLE) } : {}),
      ageMinutes: Math.round((oldest.ageMs ?? 0) / 60000),
    },
  }
}

/**
 * `reg_get` 的 render：一句话说清读到了什么。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeGet(args, value) {
  if (value.kind === 'queue') {
    const summary = value.queue ?? {}
    const oldest = summary.oldest
    const tail = oldest === null || oldest === undefined
      ? '没有积压'
      : `最老一条 ${oldest.ageMinutes ?? 0} 分钟前`
    // 读不出来的条目也要说：它们本该是某条待办，静默少一条比多报一条难发现得多。
    const broken = Number.isInteger(summary.broken) && summary.broken > 0
      ? `；另有 ${summary.broken} 条读不出来`
      : ''
    return `队列：pending ${summary.pending ?? 0} 条、taken ${summary.taken ?? 0} 条、`
      + `bad ${summary.bad ?? 0} 条、stale ${summary.stale ?? 0} 条；${tail}。`
      + `明细 ${value.entries?.length ?? 0} 条（pending 在前）${broken}。`
  }
  if (value.kind === 'slots') {
    const slots = value.slots ?? []
    const live = slots.filter(item => item.found === true && item.expired !== true).length
    const dead = slots.filter(item => item.expired === true).length
    return `寄存器：${live} 个语义槽有当前值${dead > 0 ? `、${dead} 个已过期` : ''}；`
      + `命名槽 ${value.namedCount ?? 0} 个活跃 / 共 ${value.namedTotal ?? 0} 个。`
  }
  if (value.found !== true) {
    return `${value.slot} 是空的${value.expired === true ? '（那条记录已经过期）' : ''}。`
  }
  const expiry = when(value.exp) === '' ? '不过期' : `${when(value.exp)} 过期`
  // 截断必须说出来：一个 `…` 很容易被读成「原值就到这儿」，而全文其实还躺在盘上。
  // `detail: true` 时结构化值已经是全文，这句就不该再出现 —— 否则等于让人白跑一趟。
  const expanded = args?.detail === true
  const narrow = expanded ? CLIP_DETAIL : CLIP_SUMMARY
  const raw = typeof value.value === 'string' ? value.value : JSON.stringify(value.value ?? '')
  const tail = raw.length > narrow
    ? (expanded ? `（摘要截到 ${narrow} 字，全文在 value 里）` : '（已截断，detail: true 看全文）')
    : ''
  return `${value.slot}：${summarize(value.value, narrow)}（${when(value.ts) || '时间不详'} 写，${expiry}）${tail}`
}

/**
 * `reg_set` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeSet(args, value) {
  const head = value.cleared === true ? `已清 ${value.slot}` : `已写 ${value.slot}`
  // 清槽写的那条 del 记录自己就是「立即失效」，说「已过期」只会让人以为写错了。
  const expiry = value.cleared === true ? '' : when(value.exp)
  const parts = [head]
  if (expiry !== '') parts.push(`${expiry} 过期`)
  if (value.namedCount !== undefined) parts.push(`命名槽活跃 ${value.namedCount}/${NAMED_CAP}`)
  // 句号已经在下一条模板串里了，note 不能再自带一个 —— 否则拼出「过期。。简报认不出」。
  // 这个 bug 只在 note 非空时出现，所以形状提示上线之后才露出来。
  const note = typeof value.note === 'string' ? value.note : ''
  return `${parts.join('，')}。${note}`
}

/**
 * `stack_push` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describePush(args, value) {
  const pushed = value.pushed ?? []
  const echoed = value.echoed ?? []
  const head = pushed.length === 0 ? '没有新帧' : `压入 ${pushed.length} 帧`
  const tail = echoed.length === 0
    ? ''
    : `；其中 ${echoed.length} 帧与栈里同名（「${clip(echoed[0], 30)}」等），照压了 —— 栈允许重复`
  return `${head}，小栈现在 ${value.depth} 层${tail}。`
}

/**
 * `stack_pop` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describePop(args, value) {
  const popped = value.popped
  if (popped === null || popped === undefined) return '小栈是空的，没得弹。'
  return `弹出第 ${popped.depth} 层：「${clip(popped.what, 40)}」，还剩 ${value.depth} 层。`
}

/**
 * `stack_peek` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describePeek(args, value) {
  const frames = value.frames ?? []
  if (frames.length === 0) return '小栈是空的。'
  const top = frames[0]
  const duplicate = value.duplicated > 0 ? `，其中 ${value.duplicated} 帧与别的帧同名` : ''
  return `${value.depth} 层${duplicate}，顶帧（第 ${top.depth} 层）：「${clip(top.what, 40)}」。`
}

/**
 * `queue_add` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeAdd(args, value) {
  return `投进队列：${value.id}（from ${value.from}），pending 现在 ${value.pending} 条。`
}

/**
 * `queue_take` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeTake(args, value) {
  if (value.found !== true) {
    return value.note ?? '没认领到：队列里没有这条。'
  }
  const entry = value.entry ?? {}
  const verb = value.released === true ? '退回 pending' : '认领到 taken'
  return `${verb}：${entry.id}「${clip(entry.title ?? '', CLIP_TITLE)}」，pending 还剩 ${value.pending} 条。`
}

/**
 * `queue_done` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeDone(args, value) {
  if (value.found !== true) return value.note ?? '没找到这条：它不在 taken/ 也不在 pending/。'
  const entry = value.entry ?? {}
  return `完成：${entry.id}「${clip(entry.title ?? '', CLIP_TITLE)}」，挪进 done/（done 现在 ${value.done} 条）。`
}

/**
 * `reg_check` 的 render。
 * @param args - 参数。
 * @param value - 工具返回值。
 * @returns 给模型看的一句话。
 */
function describeCheck(args, value) {
  const scope = `查了 ${value.registers} 条寄存器记录、${value.queueEntries} 条队列条目`
  // 小栈的分档不是「问题」，单列一句，不塞进 problems。带未弹帧的也算在里面。
  const stacks = []
  if (value.markedStacks > 0) stacks.push(`${value.markedStacks} 个小栈过了标记线（该留意了，${value.stackCandidates.slice(0, 2).join('、')}）`)
  if (value.expiredStacks > 0) stacks.push(`${value.expiredStacks} 个过了删除线（下次插件加载会自动清，没弹的帧一并没了）`)
  const stackNote = stacks.length > 0 ? `另：${stacks.join('；')}。` : ''
  if (value.ok === true) {
    return `${scope}：全绿（${value.expired} 条过期，属正常，不算问题）。${stackNote}`
  }
  return `${scope}，${value.problems.length} 条问题：${value.problems.slice(0, 5).join('；')}`
    + `${value.problems.length > 5 ? `；…还有 ${value.problems.length - 5} 条` : ''}`
    + (stackNote ? ` ${stackNote}` : '')
}

// ---------------------------------------------------------------- reg_get

/** 读槽、读命名槽、或者读队列摘要。 */
const TOOL_REG_GET = tool({
  name: 'reg_get',
  description: '读寄存器组。slot 给 焦点/现场/规矩/卡住/坑 时读那个语义槽，给 v: 开头的名字时读命名槽，'
    + '给 队列 时返回队列摘要（pending/taken 条数、最老一条、明细）；不给 slot 就把五个语义槽全读一遍，'
    + '并报命名槽数量与名字。detail 为 true 时展开长文全文（默认把超过 300 字的字符串截断）。'
    + '过期不隐藏：记录会标出 expired，因为「三小时前我在这件事上」比「没有」有用。',
  parameters: {
    slot: opt({ type: 'string' }, '槽名：焦点 / 现场 / 规矩 / 卡住 / 坑，或 v: 开头的命名槽，或 队列。不给就全读。'),
    detail: opt({ type: 'boolean' }, 'true 时展开全文，不截断长字符串。'),
  },
  output: {
    schema: recordOf({
      kind: need({ type: 'string', enum: ['slot', 'slots', 'queue'] }),
      slot: opt({ type: 'string' }),
      found: opt({ type: 'boolean' }),
      expired: opt({ type: 'boolean' }),
      value: opt({ type: 'json' }),
      ts: opt({ type: 'string' }),
      by: opt({ type: 'string' }),
      exp: opt({ type: 'string' }),
      slots: opt({ type: 'array', items: slotViewSchema() }),
      namedCount: opt({ type: 'integer' }, '未过期的命名槽数'),
      namedTotal: opt({ type: 'integer' }, '命名槽总条数（含已过期）'),
      namedKeys: opt({ type: 'array', items: { type: 'string' } }),
      broken: opt({ type: 'integer' }),
      expiredCount: opt({ type: 'integer' }),
      otherWriter: opt({ type: 'string' }),
      queue: opt(queueSchema()),
      entries: opt({ type: 'array', items: entrySchema() }),
    }),
    // 契约要求两个参数，但 reg_get 的呈现只看返回值，所以第一个用不上。
    render: (args, value) => [{ type: 'text', text: describeGet(args, value) }],
  },
  execute(args) {
    const expand = args.detail === true
    const registers = readRegisters()

    if (args.slot === '队列') {
      return Promise.resolve({
        kind: 'queue',
        queue: queueSummary(),
        entries: [
          ...readQueueState('pending').entries.map(entry => entryView(entry, 'pending', expand)),
          ...readQueueState('taken').entries.map(entry => entryView(entry, 'taken', expand)),
        ],
      })
    }

    if (args.slot === undefined) {
      return Promise.resolve({
        kind: 'slots',
        slots: SLOTS.map(slot => slotView(slot, registers, expand)),
        namedCount: activeNamedCount(registers.named),
        namedTotal: Object.keys(registers.named).length,
        namedKeys: Object.keys(registers.named).sort(),
        broken: registers.broken,
        expiredCount: registers.expired.size,
        ...(registers.otherWriter === undefined ? {} : { otherWriter: registers.otherWriter }),
      })
    }

    assertSlotName(args.slot, false)
    const view = slotView(args.slot, registers, expand)
    if (view.found !== true) return Promise.resolve({ kind: 'slot', slot: args.slot, found: false, expired: view.expired })
    return Promise.resolve({ kind: 'slot', ...view })
  },
})

// ---------------------------------------------------------------- reg_set

/**
 * 把 `规矩` 的 `until` 接到 `exp` 上。
 *
 * `本轮结束` 是给人看的口语，换算不了具体时刻 —— 那时退回 `规矩` 的默认寿命，并在返回里说一句。
 * 这样读侧永远只看 `exp`，不用认识这几个字。
 *
 * @param value - 要写进 `规矩` 的值。
 * @param exp - 调用方显式给的过期时刻。
 * @returns `{ exp, note }`。
 */
function expiryFromRule(value, exp) {
  if (exp !== undefined || !isObject(value)) return { exp, note: undefined }
  const until = value.until
  if (typeof until !== 'string' || until.length === 0) return { exp, note: undefined }
  if (until === '本轮结束') {
    return { exp, note: 'until 是「本轮结束」，换算不了具体时刻，exp 用了规矩的默认寿命；要精确失效就显式传 exp' }
  }
  const at = Date.parse(until)
  if (!Number.isFinite(at)) {
    throw new Error(`规矩的 until 解析不了：${JSON.stringify(until)}；给带时区的 ISO 时间，或者直接传 exp`)
  }
  return { exp: localIso(new Date(at)), note: undefined }
}

/**
 * 语义槽的值形状和渲染契约对不上时，返回一句提醒。
 *
 * **不拒绝写入**：槽的值本来就允许随手写成字符串或者别的形状，拒了会把宽松用法一起堵死。
 * 但必须当场说一句 —— 否则格式错的槽会在简报里显示成「未记」或「空的」，
 * 写入方以为成功了，读到的人以为当时没写，两头都不知道出了问题。
 *
 * @param slot - 槽名。
 * @param value - 要写的值。
 * @returns 提醒短语，或 undefined（形状没问题、或者压根不是语义槽）。
 */
function shapeNoteFor(slot, value) {
  const keys = SLOT_SHAPES[slot]
  if (keys === undefined || value === null || value === undefined) return undefined
  if (Array.isArray(value)) {
    // `坑` 的正常形状就是数组：只有「数组里装着对象、却都不是 {what, fix}」才算错。
    const sample = value.find(entry => entry !== null && typeof entry === 'object')
    if (sample === undefined) return undefined
    const hint = shapeHint(sample, keys)
    return hint === undefined ? undefined : `简报认不出这个形状：${hint}`
  }
  const hint = shapeHint(value, keys)
  return hint === undefined ? undefined : `简报认不出这个形状：${hint}`
}

/** 写一个槽；`value` 为 null 就是清。 */
const TOOL_REG_SET = tool({
  name: 'reg_set',
  description: '写一个寄存器槽。slot 是五个语义槽之一（焦点/现场/规矩/卡住/坑）或 v: 开头的命名槽。'
    + 'value 传 null 表示清除这个槽（按规矩只追加一条 del 记录，不删文件）。exp 覆盖默认寿命，'
    + '给带时区的 ISO 时间；写 `规矩` 时它和 value.until 是同一个值，不传 exp 就从 until 换算。'
    + '命名槽上限 256 个活跃：更新一个当前活跃的同名槽照常允许，新增（含重写已过期的同名槽）会被拦。',
  parameters: {
    slot: need({ type: 'string' }, '槽名：焦点 / 现场 / 规矩 / 卡住 / 坑，或 v: 开头的命名槽。'),
    value: need({ type: 'json' }, '要写的值；传 null 就是清掉这个槽。'),
    exp: opt({ type: 'string' }, '过期时刻，带时区的 ISO 时间；不给就按槽的默认寿命。'),
  },
  output: {
    schema: recordOf({
      slot: need({ type: 'string' }),
      cleared: need({ type: 'boolean' }),
      path: need({ type: 'string' }, '这次新建的寄存器文件'),
      exp: opt({ type: 'string' }),
      namedCount: opt({ type: 'integer' }),
      note: opt({ type: 'string' }),
    }),
    render: (args, value) => [{ type: 'text', text: describeSet(args, value) }],
  },
  execute(args, exec) {
    assertSlotName(args.slot, false)
    if (args.value === undefined) throw new Error('value 必填：要清槽请显式传 null')

    const by = sessionIdOf(exec)
    const clearing = args.value === null
    const named = args.slot.startsWith(NAMED_PREFIX)

    if (named && !clearing) {
      const registers = readRegisters()
      const existing = registers.named[args.slot]
      const active = existing !== undefined && !isExpired(existing)
      // 满额只拦「新增」。更新当前活跃的同名槽允许；重写已过期的同名槽等于多一个活跃槽，也算新增。
      if (!active && activeNamedCount(registers.named) >= NAMED_CAP) {
        throw new Error(`命名槽已满：${NAMED_CAP} 个活跃。先查 TTL 有没有生效（过期的会自动让位），或者先清掉不用的 ${NAMED_PREFIX}槽。`)
      }
    }

    let exp = args.exp
    if (exp !== undefined && (typeof exp !== 'string' || !Number.isFinite(Date.parse(exp)))) {
      throw new Error(`exp 要是能解析的时间：${JSON.stringify(exp)}`)
    }
    const rule = args.slot === '规矩' ? expiryFromRule(args.value, exp) : { exp, note: undefined }
    exp = rule.exp
    // 形状和渲染契约对不上时当场说一句 —— 不拦，但别让人以为写成功了。
    const shapeNote = shapeNoteFor(args.slot, clearing ? null : args.value)
    const notes = [rule.note, shapeNote].filter(n => typeof n === 'string')

    const path = writeRegister({ slot: args.slot, value: clearing ? null : args.value, by, exp })
    const written = readRecord(path)
    const expOut = typeof written?.exp === 'string' ? written.exp : undefined
    const namedCount = named ? activeNamedCount(readRegisters().named) : undefined

    return Promise.resolve({
      slot: args.slot,
      cleared: clearing,
      path,
      ...(expOut === undefined ? {} : { exp: expOut }),
      ...(namedCount === undefined ? {} : { namedCount }),
      ...(notes.length === 0 ? {} : { note: notes.join('；') }),
    })
  },
})

// ---------------------------------------------------------------- stack_push

/** 压小栈帧；同名帧照压，只在返回里说一声。 */
const TOOL_STACK_PUSH = tool({
  name: 'stack_push',
  description: '往这一场会话的小栈压帧，可以一次压多条（一次压好整段路，别边走边压）。'
    + 'frames 是字符串数组，每条一句话说清「下一步要干什么」。**同名帧照压，不会被跳过** —— '
    + '栈允许同一个问题出现在不同深度上（递归展开时很常见），返回里会说明哪几条与栈里同名，'
    + '那只是提醒，不是错误。栈按会话隔离。',
  parameters: {
    frames: need({ type: 'array', items: { type: 'string' } }, '要压的帧，一条一句；可以一次给多条。'),
  },
  output: {
    schema: recordOf({
      depth: need({ type: 'integer' }, '压完之后小栈的层数'),
      pushed: need({ type: 'array', items: recordOf({
        what: need({ type: 'string' }),
        depth: need({ type: 'integer' }),
      }) }),
      echoed: need({ type: 'array', items: { type: 'string' } }, '与栈里已有帧同名的那些帧；照压了，只是说一声'),
    }),
    render: (args, value) => [{ type: 'text', text: describePush(args, value) }],
  },
  execute(args, exec) {
    const sessionId = sessionIdOf(exec)
    const frames = args.frames
    if (!Array.isArray(frames) || frames.length === 0) throw new Error('frames 至少给一帧')
    const cleaned = []
    for (const frame of frames) {
      if (typeof frame !== 'string' || frame.trim().length === 0) throw new Error('frames 里每一帧都要是非空字符串')
      cleaned.push(frame.trim())
    }

    const before = readStack(sessionId)
    const known = new Set(before.frames.map(frame => frame.what))
    // 同名帧不算「绕」，照压 —— 栈允许同一个问题出现在不同深度上。
    // 只把这件事说出来，让人自己判断是不是真压重了。
    const echoed = cleaned.filter(what => known.has(what))

    const pushed = pushStack(sessionId, cleaned)
    return Promise.resolve({
      depth: before.frames.length + pushed.length,
      pushed: pushed.map(frame => ({ what: frame.what, depth: frame.depth })),
      echoed,
    })
  },
})

// ---------------------------------------------------------------- stack_pop

/** 弹顶帧。 */
const TOOL_STACK_POP = tool({
  name: 'stack_pop',
  description: '弹掉这一场会话小栈的顶帧：挪进 popped/（留档不删），note 记一句「这一步想完了什么」。'
    + '空栈时返回 popped 为 null，不报错。完成某一步时把它并进那一步的最后一次调用，别单独多一次往返。',
  parameters: {
    note: opt({ type: 'string' }, '这一帧为什么弹 / 想完了什么。'),
  },
  output: {
    schema: recordOf({
      depth: need({ type: 'integer' }, '弹完之后还剩几层'),
      popped: need({
        oneOf: [
          recordOf({
            what: need({ type: 'string' }),
            depth: need({ type: 'integer' }),
            ts: need({ type: 'string' }),
          }),
          { type: 'null' },
        ],
      }, '弹掉的顶帧；空栈时为 null'),
    }),
    render: (args, value) => [{ type: 'text', text: describePop(args, value) }],
  },
  execute(args, exec) {
    const sessionId = sessionIdOf(exec)
    const popped = popStack(sessionId, args.note)
    const depth = readStack(sessionId).frames.length
    if (popped === undefined) return Promise.resolve({ depth, popped: null })
    return Promise.resolve({
      depth,
      popped: {
        what: popped.what,
        depth: popped.depth ?? 0,
        ts: typeof popped.ts === 'string' ? popped.ts : '',
      },
    })
  },
})

// ---------------------------------------------------------------- stack_peek

/** 看小栈：层数和全部未弹的帧。 */
const TOOL_STACK_PEEK = tool({
  name: 'stack_peek',
  description: '看这一场会话的小栈：层数 + 全部没弹的帧（按深度降序，顶帧在前），不弹任何东西。'
    + '收工前走一次：层数不是 0 就把顶帧连剩下的抄进寄存器的 `现场` 槽，不然这一场想的东西会随目录归档一起丢。',
  parameters: {},
  output: {
    schema: recordOf({
      depth: need({ type: 'integer' }),
      duplicated: need({ type: 'integer' }, '同一句 what 出现多次的帧数'),
      frames: need({ type: 'array', items: recordOf({
        what: need({ type: 'string' }),
        depth: need({ type: 'integer' }),
        ts: need({ type: 'string' }),
      }) }),
    }),
    render: (args, value) => [{ type: 'text', text: describePeek(args, value) }],
  },
  execute(args, exec) {
    const sessionId = sessionIdOf(exec)
    const { frames, duplicated } = readStack(sessionId)
    return Promise.resolve({
      depth: frames.length,
      duplicated,
      frames: frames.map(frame => ({
        what: frame.what,
        depth: frame.depth ?? 0,
        ts: typeof frame.ts === 'string' ? frame.ts : '',
      })),
    })
  },
})

// ---------------------------------------------------------------- queue_add

/** 投一条队列事件。 */
const TOOL_QUEUE_ADD = tool({
  name: 'queue_add',
  description: '往跨会话队列投一条事件。只有三类才该进队列：kind 为 handoff（交接给另一个入口）、'
    + 'task（一句话的临时任务）、finding（不值得当场追但丢掉可惜的发现）。能当场做完的、已经在 todos 里的、'
    + '纯闲聊，都不进队列。from 是托付方，不给就记当前会话 id。title 一句话；detail 展开说清要做什么；'
    + 'deadline 是可选的期望完成日期。',
  parameters: {
    kind: need({ type: 'string' }, 'handoff / task / finding（三类之外别用队列）。'),
    title: need({ type: 'string' }, '一句话标题，建议 60 字内。'),
    from: opt({ type: 'string' }, '谁托的：会话 id 或组件名；不给就用当前会话 id。'),
    detail: opt({ type: 'string' }, '展开说明，建议 300 字内（超了不报错，只是清单里截断）。'),
    deadline: opt({ type: 'string' }, '期望完成日期，可选。'),
  },
  output: {
    schema: recordOf({
      id: need({ type: 'string' }),
      from: need({ type: 'string' }),
      path: need({ type: 'string' }, '这次新建的队列文件'),
      pending: need({ type: 'integer' }, '投完之后 pending 的条数'),
    }),
    render: (args, value) => [{ type: 'text', text: describeAdd(args, value) }],
  },
  execute(args, exec) {
    if (typeof args.title !== 'string' || args.title.trim().length === 0) throw new Error('title 不能为空')
    if (typeof args.kind !== 'string' || args.kind.trim().length === 0) throw new Error('kind 不能为空')
    const explicit = typeof args.from === 'string' && args.from.trim().length > 0 ? args.from.trim() : undefined
    const from = explicit ?? sessionIdOf(exec)

    const path = addQueueEntry({
      from,
      kind: args.kind.trim(),
      title: args.title.trim(),
      ...(args.detail === undefined ? {} : { detail: args.detail }),
      ...(args.deadline === undefined ? {} : { deadline: args.deadline }),
    })

    return Promise.resolve({
      id: basename(path, '.json'),
      from,
      path,
      pending: readQueueState('pending').entries.length,
    })
  },
})

// ---------------------------------------------------------------- queue_take

/** 认领一条；带 release 就退回 pending。 */
const TOOL_QUEUE_TAKE = tool({
  name: 'queue_take',
  description: '认领队列条目：把 id 从 pending/ 改名到 taken/，防止另一个会话重复取；不给 id 就取最老一条。'
    + 'release 为 true 时反过来：把 id 从 taken/ 退回 pending/ —— 只在人工确认原会话已经停了、'
    + '这件事确实没做完时才用（自动超时回落会让两个会话同时做同一件事）。',
  parameters: {
    id: opt({ type: 'string' }, '要认领 / 退回的 id；认领时不传就取最老一条。'),
    release: opt({ type: 'boolean' }, 'true 时把 id 从 taken/ 退回 pending/。'),
  },
  output: {
    schema: recordOf({
      found: need({ type: 'boolean' }),
      released: need({ type: 'boolean' }, '这次是不是倒退操作'),
      pending: need({ type: 'integer' }),
      entry: need({
        oneOf: [entrySchema(), { type: 'null' }],
      }, '认领到 / 退回的条目；没找到时为 null'),
      note: opt({ type: 'string' }),
    }),
    render: (args, value) => [{ type: 'text', text: describeTake(args, value) }],
  },
  execute(args) {
    const id = typeof args.id === 'string' && args.id.trim().length > 0 ? args.id.trim() : undefined
    const pending = () => readQueueState('pending').entries.length

    if (args.release === true) {
      if (id === undefined) throw new Error('release 必须带 id：不知道要退哪一条')
      const released = releaseQueueEntry(id)
      if (released === undefined) {
        return Promise.resolve({
          found: false,
          released: true,
          pending: pending(),
          entry: null,
          note: `taken/ 里没有 ${id}：它可能没被认领，或者已经被 done 了。`,
        })
      }
      return Promise.resolve({
        found: true,
        released: true,
        pending: pending(),
        entry: entryView(released, 'pending', false),
      })
    }

    const claimed = takeQueueEntry(id)
    if (claimed === undefined) {
      return Promise.resolve({
        found: false,
        released: false,
        pending: pending(),
        entry: null,
        note: id === undefined ? 'pending/ 是空的，没得认。' : `pending/ 里没有 ${id}。`,
      })
    }
    return Promise.resolve({
      found: true,
      released: false,
      pending: pending(),
      entry: entryView(claimed, 'taken', false),
    })
  },
})

// ---------------------------------------------------------------- queue_done

/** 完成一条。 */
const TOOL_QUEUE_DONE = tool({
  name: 'queue_done',
  description: '把队列条目标记完成：从 taken/（或 pending/）挪进 done/，note 记一句做完了什么。'
    + 'done/ 是流水不是栈，按时间先进先出；收工时把「昨天以前」的完成条目压成一行写进 memory/recent。',
  parameters: {
    id: need({ type: 'string' }, '要完成的条目 id。'),
    note: opt({ type: 'string' }, '做完了什么。'),
  },
  output: {
    schema: recordOf({
      found: need({ type: 'boolean' }),
      done: need({ type: 'integer' }, '完成之后 done/ 的条数'),
      entry: need({
        oneOf: [entrySchema(), { type: 'null' }],
      }, '完成的条目；没找到时为 null'),
      note: opt({ type: 'string' }),
    }),
    render: (args, value) => [{ type: 'text', text: describeDone(args, value) }],
  },
  execute(args) {
    if (typeof args.id !== 'string' || args.id.trim().length === 0) throw new Error('id 不能为空')
    const done = completeQueueEntry(args.id.trim(), args.note)
    const total = readQueueState('done').entries.length
    if (done === undefined) {
      return Promise.resolve({
        found: false,
        done: total,
        entry: null,
        note: `taken/ 和 pending/ 里都没有 ${args.id.trim()}。`,
      })
    }
    return Promise.resolve({
      found: true,
      done: total,
      entry: entryView(done, 'done', false),
    })
  },
})

// ---------------------------------------------------------------- reg_check

// 下面六个函数是 reg_check 专用的检查项，故意放在工具定义前面：
// 读的时候先看「查什么」（这六个），再看「怎么把结果说给人听」（`describeCheck`），
// 顺序比把它们夹在别的工具定义中间顺。

/**
 * 寄存器文件的格式检查。
 * @param problems - 问题清单，往这儿追加。
 * @param stats - 计数。
 */
function checkRegisters(problems, stats) {
  const root = join(getStateRoot(), 'registers')
  for (const month of listDirs(root).filter(entry => MONTH_DIR.test(entry)).sort()) {
    for (const file of listFiles(join(root, month)).sort()) {
      const where = `registers/${month}/${file}`
      const record = readRecord(join(root, month, file))
      if (record === undefined) {
        problems.push(`${where} 解析不了`)
        continue
      }
      stats.registers += 1
      if (typeof record.ts !== 'string') problems.push(`${where} 缺 ts`)
      if (typeof record.by !== 'string') problems.push(`${where} 缺 by`)
      const key = record.key
      const semantic = typeof key === 'string' && SLOTS.includes(key)
      const named = typeof key === 'string' && key.startsWith(NAMED_PREFIX) && key.length > NAMED_PREFIX.length
      if (!semantic && !named) {
        problems.push(`${where} 的 key ${JSON.stringify(key)} 既不是 ${SLOTS.join('/')}，也不是 ${NAMED_PREFIX} 开头的命名槽`)
      }
      // 过期只计数：记录过期是正常状态，文件不用清，读侧会标出来。
      if (isExpired(record)) stats.expired += 1
    }
  }
}

/**
 * 队列条目的格式检查。
 * @param problems - 问题清单，往这儿追加。
 * @param stats - 计数。
 */
function checkQueue(problems, stats) {
  const seen = new Map()
  for (const state of QUEUE_STATES) {
    const dir = join(getStateRoot(), 'queue', state)
    for (const file of listFiles(dir).sort()) {
      const where = `queue/${state}/${file}`
      const id = file.slice(0, -'.json'.length)
      const entry = readRecord(join(dir, file))
      if (entry === undefined) {
        problems.push(`${where} 解析不了`)
        continue
      }
      stats.queueEntries += 1
      for (const field of ['id', 'from', 'kind', 'title']) {
        if (typeof entry[field] !== 'string' || entry[field].length === 0) problems.push(`${where} 缺 ${field}`)
      }
      if (typeof entry.id === 'string' && entry.id !== id) {
        problems.push(`${where} 里的 id ${JSON.stringify(entry.id)} 与文件名不一致`)
      }
      const previous = seen.get(id)
      if (previous !== undefined) problems.push(`id ${id} 同时出现在 queue/${previous} 和 queue/${state}（同一个 id 只能在一种状态里）`)
      else seen.set(id, state)
    }
  }
}

/**
 * `规矩` 的 `until` 检查。
 *
 * 用 `readRegisters()` 取最新值 —— 跟读侧看到的是同一份东西，不另写一套取最新的逻辑。
 * `本轮结束` 保留为合法字面量：写入那一刻换算成具体时间更好，但口语留着也能读。
 *
 * @param problems - 问题清单，往这儿追加。
 * @param registers - `readRegisters()` 的结果。
 */
function checkRules(problems, registers) {
  const record = registers.slots['规矩']
  if (record === undefined || !isObject(record.value)) return
  const until = record.value.until
  if (until === undefined) {
    problems.push('规矩槽最新那条没有 until：规矩要写「到什么时候」')
    return
  }
  if (typeof until !== 'string' || until.length === 0) {
    problems.push(`规矩槽的 until 不是非空字符串：${JSON.stringify(until)}`)
    return
  }
  if (until === '本轮结束') return
  if (!Number.isFinite(Date.parse(until))) {
    problems.push(`规矩槽的 until 既不是可解析的时间，也不是「本轮结束」：${JSON.stringify(until)}`)
  }
}

/**
 * `现场` 引用的 todos 快照是否存在。
 *
 * 只查 `现场`：`现场` 是「被打断的那个断点」，它指向的快照没了，恢复时就找不到依据。
 * 引用写在 `value.todo` 上（可以是 `2026-01-02_03-04_todos_sweep`，也可以带 `.md`）。
 *
 * @param problems - 问题清单，往这儿追加。
 * @param registers - `readRegisters()` 的结果。
 */
function checkSceneTodo(problems, registers) {
  const record = registers.slots['现场']
  if (record === undefined || !isObject(record.value)) return
  const ref = record.value.todo
  if (typeof ref !== 'string' || ref.length === 0) return
  const dir = todosDir()
  // 没配工作区根时无从核对：那是「没给依据」，不是「快照丢了」，不能报成问题。
  if (dir.length === 0) return
  const direct = join(dir, ref)
  const withSuffix = join(dir, `${ref}.md`)
  if (!existsSync(direct) && !existsSync(withSuffix)) {
    problems.push(`现场引用的 todos 快照不存在：${ref}（找过 ${direct} 和 ${withSuffix}）`)
  }
}

/**
 * 语义槽值的形状检查：写了值、但简报渲染认不出字段的，列出来。
 *
 * 和 `checkRegisters` 管的是两件事：那个查「文件本身合不合法」，
 * 这个查「值确实写进去了、读出来却等于没写」。
 *
 * @param problems - 问题清单，往里 push。
 * @param registers - `readRegisters()` 的结果。
 */
function checkSlotShapes(problems, registers) {
  for (const slot of SLOTS) {
    const record = registers.slots?.[slot]
    if (record === undefined) continue
    const note = shapeNoteFor(slot, record.value)
    if (note === undefined) continue
    problems.push(`槽 ${slot}：${note}（reg_get ${slot} 看原文）`)
  }
}

/**
 * 检查小栈的目录形状。
 *
 * 每个会话独占一个子目录、帧只能待在自己那个里。要是有 `.json` 直接躺在
 * `stack/small/` 底下，说明有谁把帧写到了公共位置 —— 那一错就是两个会话的思路
 * 混在一起，压/弹全错位。查目录形状比查内容便宜得多，先查这个。
 *
 * @param problems - 问题清单，往里 push。
 */
function checkStackLayout(problems) {
  const dir = join(getStateRoot(), 'stack', 'small')
  let loose
  try {
    loose = readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name)
  } catch {
    // 目录还不存在 —— 那是「还没人用过小栈」，不是问题。
    return
  }
  if (loose.length > 0) {
    problems.push(`小栈目录下直接躺着 ${loose.length} 个帧文件，应该在各自会话的子目录里：${loose.slice(0, 3).join('、')}`)
  }
}

/**
 * 把简报真渲染一遍，看行数有没有失控。
 *
 * 超过 40 行说明**压缩逻辑没生效**，那是代码 bug（不是「内容写多了」），所以算问题。
 * 29–40 是「压过了」的正常区间，只记进 stats 让人看得见，不报错。
 *
 * @param problems - 问题清单。
 * @param stats - 统计对象，会补一个 `briefRows`。
 */
function checkBriefRows(problems, stats) {
  let text
  try {
    // 传个假会话 id 就行：简报只要它来写「本会话 xxx」，不参与其他判断。
    text = renderBrief({ sessionId: 'reg-check' })
  } catch (error) {
    problems.push(`简报渲染抛异常：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const rows = estimateRows(text.split('\n'))
  stats.briefRows = rows
  if (rows > 40) {
    problems.push(`简报渲染出 ${rows} 行（按 80 列折行估算），超过 40 行的硬上限 —— 压缩逻辑没生效`)
  }
}

/**
 * 数一遍会话小栈的分档：过标记线的、过删除线的。带未弹帧的照样算进去，只把帧数报出来。
 *
 * **不进 problems**：这两个数是提示，不是错误。过标记线只是「该留意了」，过删除线的
 * 下次插件加载会被自动清掉（判定逻辑在 `store.mjs` 的 `judgeStack`，这里只报数）。
 *
 * @param problems - 问题清单（这里不用，签名保持一致）。
 * @param stats - 统计对象，会补 `markedStacks` / `expiredStacks` / `stackCandidates`。
 */
function checkPrunableStacks(problems, stats) {
  try {
    const scan = scanPrunableStacks()
    stats.markedStacks = scan.marked.length
    stats.expiredStacks = scan.expired.length
    stats.stackCandidates = [...scan.expired, ...scan.marked]
      .map(item => `${item.sessionId}（最近写入 ${item.lastWrite}${item.frames > 0 ? `，还有 ${item.frames} 帧没弹` : ''}）`)
  } catch {
    // 小栈目录读不出来不该让整个自检失败 —— 那属于「查不了」，不是「有问题」。
    stats.markedStacks = 0
    stats.expiredStacks = 0
    stats.stackCandidates = []
  }
}

/** 跑机器能查的那几条不变量，把问题列出来 —— 有问题也不抛错。 */
const TOOL_REG_CHECK = tool({
  name: 'reg_check',
  description: '检查寄存器组自己的自洽性，返回问题清单（不是失败就抛错，是把问题一条条列出来）。'
    + '查：寄存器文件能不能解析、有没有 ts/by、key 是不是五个语义槽之一或 v: 开头；'
    + '**五个语义槽的值形状能不能被简报认出来**（比如把 `现场` 写成 `{事:...}`，而渲染认的是 '
    + '`{task,stop,resume}`，就会在 results 里列出来并写明实际键名）；队列条目有没有 '
    + 'id/from/kind/title、id 与文件名是否一致、同一个 id 有没有出现在两个状态目录；`规矩` 的 until '
    + '是不是可解析时间或「本轮结束」；`现场` 引用的 todos 快照在不在；小栈目录下有没有帧文件'
    + '直接躺在会话子目录外面；简报真渲染一遍、估算行数有没有超过 40；'
    + '小栈里有没有超过保留期的（**带未弹帧的也算**，只报个数与帧数，本工具不删任何东西）。'
    + '过期只计数、不算问题（过期是正常状态）。设计里那几条机器查不了的（并发写法、读写对应、注入过滤）不在这儿。',
  parameters: {},
  output: {
    schema: recordOf({
      ok: need({ type: 'boolean' }, 'problems 为空就是 true'),
      problems: need({ type: 'array', items: { type: 'string' } }),
      expired: need({ type: 'integer' }, '过期记录数（正常状态，不算问题）'),
      registers: need({ type: 'integer' }, '扫过的寄存器记录数'),
      queueEntries: need({ type: 'integer' }, '扫过的队列条目数'),
      briefRows: opt({ type: 'integer' }, '简报按 80 列折行估算出的行数（超过 40 会记进 problems）'),
      markedStacks: need({ type: 'integer' }, '过了标记线的小栈个数（含还有未弹帧的；提示，不是问题）'),
      expiredStacks: need({ type: 'integer' }, '过了删除线的小栈个数（含还有未弹帧的；下次插件加载会被自动清掉）'),
      stackCandidates: need({ type: 'array', items: { type: 'string' } }, '那些小栈：会话 id、最近写入时刻、还剩几帧没弹'),
    }),
    render: (args, value) => [{ type: 'text', text: describeCheck(args, value) }],
  },
  execute() {
    const problems = []
    const stats = { registers: 0, queueEntries: 0, expired: 0 }
    checkRegisters(problems, stats)
    checkQueue(problems, stats)
    // `规矩` 和 `现场` 用的是读侧那份「最新值」，扫一遍就够，别为了两个槽再各扫一次。
    const registers = readRegisters()
    checkRules(problems, registers)
    checkSceneTodo(problems, registers)
    checkSlotShapes(problems, registers)
    checkStackLayout(problems)
    checkBriefRows(problems, stats)
    checkPrunableStacks(problems, stats)
    return Promise.resolve({
      ok: problems.length === 0,
      problems,
      expired: stats.expired,
      registers: stats.registers,
      queueEntries: stats.queueEntries,
      briefRows: stats.briefRows,
      markedStacks: stats.markedStacks ?? 0,
      expiredStacks: stats.expiredStacks ?? 0,
      stackCandidates: stats.stackCandidates ?? [],
    })
  },
})

/** 九个工具，注册顺序就是工具表里的顺序。 */
const TOOLS = [
  TOOL_REG_GET,
  TOOL_REG_SET,
  TOOL_STACK_PUSH,
  TOOL_STACK_POP,
  TOOL_STACK_PEEK,
  TOOL_QUEUE_ADD,
  TOOL_QUEUE_TAKE,
  TOOL_QUEUE_DONE,
  TOOL_REG_CHECK,
]

/**
 * 把九个工具挂到 `ctx.tools` 上。
 *
 * 挂载点二选一：要么 `index.mjs` 在自己的 `apply` 里调这个函数（并把 `'tools'` 加进它的 `inject`），
 * 要么把本文件直接当插件挂 —— 那样走下面的 `apply`。
 *
 * @param ctx - 带 `tools` 服务的插件上下文。
 */
export function registerRegisters(ctx) {
  for (const tool of TOOLS) ctx.tools.register(tool)
}

/**
 * 作为独立 Cordis 插件挂载时的入口（`name` / `inject` 在上面）。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  registerRegisters(ctx)
}

/** 九个工具定义，调试和外部核对用。 */
export const tools = TOOLS
