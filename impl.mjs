/**
 * 寄存器组 · 读侧（真正的实现）。
 *
 * 这个文件由 `index.mjs` 那个薄壳动态加载 —— 为什么要有壳，见那边文件头的注释。
 *
 * 每轮第一步（`agent/pre-step`，`step === 1`）渲染一条开机简报，挂在这轮请求前面。
 * 骨架照 DSH 自带的 `tmux-context` 插件：首步取一次状态 → 渲染 → 记状态指纹 →
 * 指纹没变就不重注入 → 出错静默、只记 warning。
 *
 * 这个文件只负责「什么时候注入」；读盘在 `store.mjs`，排版在 `brief.mjs`。
 *
 * 零 import 策略：不 import 任何 DSH 包，也不 import 外部 npm 包。外置 bundle 从 profile
 * 之外加载，解析不到 `@deepseek-ai/*`；官方示例插件（dsh-think-zh）同样刻意保持零 import。
 * 需要 DSH 的东西（工具注册表、会话对象）全部从 `ctx` / 事件入参上拿。
 */

import { randomUUID } from 'node:crypto'

import { configureStore, fingerprint, pruneStacks, readQueueState, readRegisters, readStack } from './store.mjs'
import { collectFingerprintParts, configureBrief, readMemoryRecent, readTodos, renderBrief } from './brief.mjs'
import { registerRegisters } from './tools.mjs'

/** 写进消息 `source.plugin` 的标记。跟入口 `index.mjs` 的 `name` 是同一个字面量，改要一起改。 */
const PLUGIN_NAME = 'songline'

/** 指纹记录最多留多少个会话，超了按插入顺序淘汰最老的 —— 防止长期开着越攒越多。 */
const PRINT_CACHE_LIMIT = 200

/**
 * 插件设置。入口 `attach()` 时按 `Config` 设一次；没设就是这里的默认值。
 *
 * 默认 `workspaces` 为空 = 不过滤，每个会话都注入。这样装完立刻能看见它在干什么；
 * 觉得吵就配上「只在哪个工作区注入」（README 有例子）。
 */
let settings = defaultSettings()

/**
 * 默认设置。
 * @returns 一份新的设置对象。
 */
function defaultSettings() {
  return { workspaces: [], briefLines: 28, focusChars: 200 }
}

/**
 * 覆盖设置。字段不合法就忽略、保留默认值 —— 配置校验由 `Config` 负责报错，
 * 这里只保证不会因为一个坏字段把整个插件搞挂。
 * @param config - 入口交下来的配置。
 */
export function configure(config = {}) {
  if (Array.isArray(config.workspaces)) {
    settings.workspaces = config.workspaces
      .filter(root => typeof root === 'string' && root.trim().length > 0)
      .map(root => root.trim())
  }
  if (Number.isInteger(config.briefLines) && config.briefLines > 0) settings.briefLines = config.briefLines
  if (Number.isInteger(config.focusChars) && config.focusChars > 0) settings.focusChars = config.focusChars
}

/**
 * 这一场该不该注入、以哪个根注入。
 *
 * 匹配方式：会话 cwd 等于配置里的某个工作区根。`workspaces` 为空时不过滤 ——
 * 那样提醒会话、群聊会话也会收到简报，所以 README 建议把它配上。
 *
 * @param agent - 这一轮拿到的 agent。
 * @returns 匹配到的工作区根（就是 cwd），或 `undefined`（不该注入）。
 */
export function matchedWorkspace(agent) {
  const cwd = agent?.session?.header?.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) return undefined
  if (settings.workspaces.length === 0) return cwd

  // 两边都先归一：Windows 上 `D:\a\b` 和 `D:/a/b` 是同一个目录。
  // 只比 lowercase 的话，「配置里写了正斜杠」这一种写法会静默失效 ——
  // 它的表现是「简报不出现」，属于最难查的那类，所以宁可多归一一步。
  for (const root of settings.workspaces) {
    if (normalizePath(root) === normalizePath(cwd)) return cwd
  }
  return undefined
}

/**
 * 路径归一：分隔符统一成 `/`、去掉尾部斜杠、转小写。
 * 只用来比较，不拿去拼文件路径。
 * @param path - 任意写法的工作区路径。
 * @returns 可比较的字符串。
 */
export function normalizePath(path) {
  return String(path).replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 把渲染简报和算指纹要用的东西一次读齐，两边共用同一份。
 *
 * 分开读会让「渲染时看到的状态」和「指纹记录的状态」不是同一时刻的 —— 那正是
 * 重复注入或者漏注入的来源。
 *
 * @param sessionId - 当前会话 id，小栈按它隔离。
 * @returns `renderBrief` 和 `collectFingerprintParts` 都能吃的入参。
 */
function collectState(sessionId) {
  return {
    sessionId,
    registers: readRegisters(),
    // 简报只要条数和最老一条，但指纹要 `taken/` 的认领时刻 —— 所以两态都读回来。
    queue: {
      pending: readQueueState('pending').entries,
      taken: readQueueState('taken').entries,
    },
    stack: readStack(sessionId),
    memory: readMemoryRecent(),
    todos: readTodos(),
  }
}

/**
 * 造一条插件来源的 user 消息。
 *
 * 手写而不用 DSH 的 `createUserMessage`：那个函数做的是「补 id + role，然后冻结」，
 * 没有别的秘密。`source` 让消息在会话记录里标成插件快照，跟用户真说的话区分得开。
 *
 * @param input.text - 简报正文。
 * @returns 一条冻结的 user 消息。
 */
function userMessage({ text }) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'plugin',
      plugin: PLUGIN_NAME,
      form: 'snapshot',
      sections: Object.freeze([Object.freeze({ name: PLUGIN_NAME, text })]),
    }),
  })
}

/**
 * 给一个插件上下文挂上读侧和写侧。
 *
 * @param ctx - 插件上下文（要带 `agents` 和 `tools` 服务）。
 * @param config - 入口校验过的配置。
 */
export async function attach(ctx, config = {}) {
  configure(config)
  configureStore({
    dataDir: config.dataDir,
    focusTtlMinutes: config.focusTtlMinutes,
    contextTtlMinutes: config.contextTtlMinutes,
    warnTtlDays: config.warnTtlDays,
    takenStaleMinutes: config.takenStaleMinutes,
    stackTtlDays: config.stackTtlDays,
    stackMarkDays: config.stackMarkDays,
  })
  configureBrief({ briefLines: settings.briefLines, focusChars: settings.focusChars })

  // 写侧九个工具。合在这一个插件里，patch 里就只挂一处 —— 少一处会加载失败的地方。
  registerRegisters(ctx)

  // 小栈的清理：插件加载时扫一次，超过 `stackTtlDays`（默认 7 天）的目录删掉 —— 不管它还
  // 剩几帧没弹（2026-11-30 主人定的口径：1 天标记、7 天照删）。
  //
  // 为什么不挂定时器：栈只在会话里被写，加载这一次足够把陈年旧栈收掉；常驻定时器要多一份
  // 生命周期管理，而这个仓库刻意不引第三方依赖、也不爱多开后台任务。
  //
  // 边界全在 `store.mjs` 的 `judgeStack`：读盘不干净的一律不删、删之前再判一次；
  // 没弹完的帧不豁免，但要在日志里写清丢了几帧 —— 不能让它无声消失。
  try {
    const pruned = pruneStacks()
    if (pruned.removed.length > 0) {
      const list = pruned.removed
        .map(item => `${item.sessionId}（最近写入 ${item.lastWrite}，原有 ${item.popped} 帧归档${item.frames > 0 ? `，${item.frames} 帧没弹` : ''}）`)
        .join('、')
      ctx.logger.info(`songline: 清掉 ${pruned.removed.length} 个过期小栈：${list}`)
    }
    for (const item of pruned.skipped) {
      ctx.logger.warn(`songline: 小栈 ${item.sessionId} 没清：${item.reason}`)
    }
  } catch (error) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    ctx.logger.warn(`songline: 清空小栈时出错（不影响其他功能）：${detail}`)
  }

  // 只读状态面板。挂在 DSH Web 那台服务器上（`/songline`）；webServer 服务不在场
  // （headless profile）时 `panel.registerPanel` 内部那次 `ctx.inject` 不会执行，其余照旧。
  //
  // 走带时间戳的动态 import，理由和入口那层一样：面板会反复调样式，静态 import
  // 就得 push + 重装 + 重启才看得见改动。panel.mjs 与 store.mjs 之间的 import 不带
  // query，所以拿到的仍是已经 `configureStore` 过的那一份 —— 数据根不会退回默认值。
  //
  // `panel: false` 关掉它：这条路由不经过 Web 自己的登录态，值不值得一直开着由部署方定。
  if (config.panel !== false) {
    try {
      const panel = await import(`./panel.mjs?v=${Date.now()}`)
      panel.registerPanel(ctx)
    } catch (error) {
      // 面板是附加视图，挂不上（比如 webServer 的 API 变了）不能拖垮简报和九个工具。
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      ctx.logger.warn(`songline: 状态面板没挂上：${detail}`)
    }
  }

  // sessionId → 上次注入时的状态指纹。
  //
  // 用内存 Map 而不是 `ctx.sessionProjections`：那要多一个 zod 依赖，而重启丢一次的
  // 代价只是「这个会话多注入一遍简报」，比多一条「插件加载失败、整个 patch 回滚」的路划算。
  const lastPrint = new Map()

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()

    // 已经拒了、已经中断、或者不是这一步 —— 都不插手。
    if (decision.kind === 'reject' || signal?.aborted === true || step !== 1) return decision
    const workspace = matchedWorkspace(agent)
    if (workspace === undefined) return decision

    // 简报读的 `memory/recent` 和 `todos/` 都在这个工作区根下。
    configureBrief({ workspaceRoot: workspace })

    const sessionId = agent.session.header.id

    // 这两个变量要活到 try 外面（记账和拼消息都要用），所以先声明再在 try 里赋值。
    let text
    let print
    try {
      const state = collectState(sessionId)
      print = fingerprint(collectFingerprintParts(state))
      // 状态没变就别重讲一遍 —— 简报里的时间每秒都在动，比它等于永远「变了」。
      if (lastPrint.get(sessionId) === print) return decision
      text = renderBrief(state)
    } catch (error) {
      // 简报是附带信息，出什么事都不能挡住这一轮。
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      ctx.logger.warn(`songline: 渲染失败，这一轮不注入：${detail}`)
      return decision
    }

    // 只在渲染成功之后才记账：渲染失败时不记，下一轮还会再试。
    // 先删再塞是为了把它挪到末尾，让 Map 的插入顺序当 LRU 用。
    lastPrint.delete(sessionId)
    lastPrint.set(sessionId, print)
    if (lastPrint.size > PRINT_CACHE_LIMIT) {
      lastPrint.delete(lastPrint.keys().next().value)
    }

    return {
      ...decision,
      messages: [
        userMessage({ text }),
        ...decision.messages,
      ],
    }
  }, { prepend: true })
}
