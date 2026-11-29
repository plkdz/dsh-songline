/**
 * 只读状态面板：把寄存器 / 队列 / 小栈摊成一张网页。
 *
 * ## 为什么挂在 3080 上，而不是另起一个服务
 *
 * DSH Web 自带 `@deepseek-ai/dsh-host-webserver`，插件能用
 * `ctx.webServer.register({ kind, path, handler })` 往同一个 `node:http` 服务器上挂路由。
 * 于是面板跟 Web 同生共死：不用多一个进程、不用管开机恢复、不用另配一个端口，
 * 也不用把「谁在读哪个数据根」这件事再抄一遍。
 *
 * ## 这条路由只有在 webServer 服务在场时才注册
 *
 * `index.mjs` 的 `inject` 是**必需依赖**语义：写进去而服务不在，整行加载就失败。
 * headless profile 里没有 webServer（定时巡检的会话不需要网页），真写进去会让那边
 * 直接起不来。所以这里用 `ctx.inject(['webServer'], …)` 开一个子插件 —— 服务不在场，
 * 这段回调根本不执行，插件其余部分照常工作。
 *
 * ## 数据只从 store.mjs 来
 *
 * 面板不另写一套读盘逻辑：`readRegisters` / `readQueueState` / `readStack` 就是简报
 * 用的那三个函数。各读各的迟早出现「面板上写着有焦点、简报却说无焦点」。
 * 唯一自己动手的是「列出全部会话的小栈目录」—— 简报只关心当前会话，store 里没有
 * 这个方向的函数，加进去只会给写侧添一条没人用的导出。
 *
 * ## 页面用轮询，不用 SSE
 *
 * 数据面是几十个小 JSON，1 秒读一遍比维护一条长连接便宜得多，也少一类「连接挂了
 * 页面还显示旧数」的坑。页面自己带 `no-store`，不缓存。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  NAMED_CAP,
  SLOTS,
  activeNamedCount,
  getStateRoot,
  isExpired,
  readQueueState,
  readRegisters,
  readStack,
  scanPrunableStacks,
  takenStaleMs,
} from './store.mjs'

/** 面板路由前缀。改这里，页面的 fetch 路径也跟着改（`panel.html` 里写死同一串）。 */
const BASE = '/songline'

/** `done/` 是只进不出的流水，页面上只留最近的这些条。 */
const DONE_LIMIT = 20

/** 小栈目录扫到的最多会话数（按最近写入排序后截断）——防止攒了几百个会话时一屏刷不完。 */
const STACK_LIMIT = 12

/**
 * 读一个会话目录里有多少帧被弹掉过。
 * @param dir - 会话的小栈目录。
 * @returns 条数；目录不存在就是 0。
 */
function countPopped(dir) {
  try {
    return readdirSync(join(dir, 'popped'), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .length
  } catch {
    return 0
  }
}

/**
 * 这个目录最后一次动过是什么时候（毫秒时间戳）。
 * @param dir - 目录。
 * @returns 时间戳；stat 失败返回 0。
 */
function dirMtime(dir) {
  try {
    return statSync(dir).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 列出所有还留着帧的会话小栈，最近动过的在前。
 *
 * 判据是「目录里还有 `*.json`」而不是「目录存在」——`pop` 全部弹完之后目录还在，
 * 把空栈也列出来只会让页面塞满几十个「0 层」。
 *
 * @returns `[{ sessionId, dir, mtime }]`。
 */
function listStackSessions() {
  const root = join(getStateRoot(), 'stack', 'small')
  let names
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }

  const found = []
  for (const sessionId of names) {
    const dir = join(root, sessionId)
    let frames = 0
    try {
      frames = readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
        .length
    } catch {
      frames = 0
    }
    if (frames === 0) continue
    found.push({ sessionId, dir, mtime: dirMtime(dir), frames })
  }
  return found.sort((a, b) => b.mtime - a.mtime).slice(0, STACK_LIMIT)
}

/**
 * 一条寄存器记录摊成页面能直接用的形状。
 *
 * 保留 `exp` 和 `expired` 两个字段分开：过期不等于删除，页面上要能看出「这条是什么
 * 时候写的、什么时候失效的」，只给一个布尔就说不清「多久以前的事」。
 *
 * @param record - store 里的原始记录。
 * @param now - 当前时刻。
 * @returns 展开后的对象。
 */
function flattenRegister(record, now) {
  return {
    key: record.key,
    ts: record.ts,
    by: record.by ?? null,
    exp: record.exp ?? null,
    expired: record.del === true ? false : isExpired(record, now),
    value: record.value ?? null,
  }
}

/**
 * 队列各态一次读齐，`done` 只留最近若干条。
 * @returns `{ pending, taken, done, stale, bad }`，每项是条目数组。
 */
function collectQueue() {
  const pending = readQueueState('pending').entries
  const taken = readQueueState('taken').entries
  const done = readQueueState('done').entries
  const stale = readQueueState('stale').entries
  const bad = readQueueState('bad').entries

  const limit = takenStaleMs()
  const slim = entry => ({
    id: entry.id,
    from: entry.from ?? null,
    kind: entry.kind ?? null,
    title: entry.title ?? null,
    detail: entry.detail ?? null,
    ts: entry.ts ?? null,
    deadline: entry.deadline ?? null,
    takenAt: entry.takenAt ?? null,
    doneAt: entry.doneAt ?? null,
    note: entry.note ?? null,
    // 这里**不给 ageMs**：那个数每秒都在长，塞进页面就等于「每秒都算内容变了」，
    // 页面每秒重画一次，展开的详情每次都被收回去（codex 2026-11-30 复现）。
    // 页面要看「多久以前」，拿 ts / takenAt / doneAt 自己算。
    // 「认领超时」只在 taken 里才有意义；其余状态一律 false。
    overdue: false,
  })

  return {
    pending: pending.map(slim),
    taken: taken.map(entry => {
      const item = slim(entry)
      item.overdue = (entry.ageMs ?? 0) > limit
      return item
    }),
    // 「最近完成」按**完成时刻**取，不按投递时刻：一条三天前投的活今天才做完，
    // 按 ts 截会被刚投的短活挤掉，页面上就看不见真正刚做完的那件。
    done: [...done]
      .sort((a, b) => Date.parse(a.doneAt ?? a.ts ?? 0) - Date.parse(b.doneAt ?? b.ts ?? 0))
      .slice(-DONE_LIMIT)
      .reverse()
      .map(slim),
    stale: stale.map(slim),
    bad: bad.map(slim),
    counts: {
      pending: pending.length,
      taken: taken.length,
      done: done.length,
      stale: stale.length,
      bad: bad.length,
      overdue: taken.filter(entry => (entry.ageMs ?? 0) > limit).length,
    },
    takenStaleMinutes: Math.round(limit / 60000),
  }
}

/**
 * 一次把页面上所有块的状态读齐。
 *
 * 每个块各自 try：某一块读坏了（比如一个月份目录权限不对）不该让整张页面变白，
 * 页面上留一句错就够了。
 *
 * @param now - 当前时刻，测试用。
 * @returns 面板 JSON。
 */
export function collectPanelState(now = new Date()) {
  const data = {
    now: now.toISOString(),
    stateRoot: getStateRoot(),
    namedCap: NAMED_CAP,
    registers: { slots: [], named: [], expiredKeys: [], broken: 0, namedActive: 0, namedLimit: NAMED_CAP },
    queue: { pending: [], taken: [], done: [], stale: [], bad: [], counts: {} },
    stacks: [],
    panelError: null,
  }

  try {
    const registers = readRegisters(now)
    for (const key of SLOTS) {
      const record = registers.slots[key]
      data.registers.slots.push(record === undefined
        ? { key, empty: true }
        : { key, empty: false, ...flattenRegister(record, now) })
    }
    data.registers.named = Object.values(registers.named)
      .map(record => flattenRegister(record, now))
      .sort((a, b) => a.key.localeCompare(b.key))
    data.registers.broken = registers.broken
    data.registers.namedActive = activeNamedCount(registers.named, now)
    // 过期的槽名单独列出来：页面上要给「过期但还留着」的那几个一个位置。
    data.registers.expiredKeys = [...registers.expired]
  } catch (error) {
    data.registers.error = String(error?.message ?? error)
  }

  try {
    data.queue = collectQueue()
  } catch (error) {
    data.queue = { pending: [], taken: [], done: [], stale: [], bad: [], counts: {}, error: String(error?.message ?? error) }
  }

  try {
    data.stacks = listStackSessions().map(({ sessionId, dir, mtime, frames }) => {
      const stack = readStack(sessionId)
      return {
        sessionId,
        depth: stack.frames.length,
        popped: countPopped(dir),
        broken: stack.broken ?? 0,
        mtime: new Date(mtime).toISOString(),
        frames: stack.frames.map(frame => ({
          what: frame.what,
          depth: frame.depth ?? 0,
          ts: frame.ts ?? null,
        })),
      }
    })
  } catch (error) {
    data.stacks = []
    data.stacksError = String(error?.message ?? error)
  }

  // 小栈的分档 —— 过了标记线/删除线的会话都列在这里，不管它还剩几帧没弹：
  // 没弹完的照样到期（2026-11-30 改的口径），页面上得看得见「这次会丢掉几帧」。
  try {
    const scan = scanPrunableStacks(now)
    data.prunable = {
      markDays: scan.markDays,
      ttlDays: scan.ttlDays,
      marked: scan.marked.length,
      expired: scan.expired.length,
      sessions: [...scan.expired, ...scan.marked].slice(0, 5).map(item => ({
        sessionId: item.sessionId,
        lastWrite: item.lastWrite,
        popped: item.popped,
        frames: item.frames,
        expired: scan.expired.includes(item),
      })),
      skipped: scan.skipped.length,
    }
  } catch (error) {
    data.prunable = { markDays: 0, ttlDays: 0, marked: 0, expired: 0, sessions: [], skipped: 0, error: String(error?.message ?? error) }
  }

  return data
}

/**
 * 页面本体。每次请求都从磁盘读一遍 —— 面板是给自己改样式用的，改了刷新就看见，
 * 不用重装插件（重装要 push + 重启 Web，代价高得多）。文件很小，一次读盘几毫秒。
 * @returns HTML 源码。
 */
function readPanelHtml() {
  const path = new URL('./panel.html', import.meta.url)
  return readFileSync(path, 'utf8')
}

/**
 * 写一条响应。
 * @param res - 响应对象。
 * @param status - 状态码。
 * @param type - Content-Type。
 * @param body - 响应体。
 */
function send(res, status, type, body) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store, max-age=0',
    // 面板只给本机看，但这条路由不过 Web 的登录态 —— 顺手把 referrer 也掐掉。
    'Referrer-Policy': 'no-referrer',
  })
  res.end(body)
}

/**
 * `GET /songline` —— 页面。
 * @param req - 请求。
 * @param res - 响应。
 */
function servePage(req, res) {
  try {
    send(res, 200, 'text/html; charset=utf-8', readPanelHtml())
  } catch (error) {
    send(res, 500, 'text/plain; charset=utf-8', `panel.html 读不出来：${error?.message ?? error}`)
  }
}

/**
 * `GET /songline/state` —— 页面轮询的数据。
 * @param req - 请求。
 * @param res - 响应。
 */
function serveState(req, res) {
  try {
    const payload = collectPanelState()
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify(payload))
  } catch (error) {
    // 读盘全崩（比如 dataDir 指错到不存在的盘）也要让页面拿到一句人话，而不是 404。
    send(res, 200, 'application/json; charset=utf-8',
      JSON.stringify({ panelError: String(error?.message ?? error) }))
  }
}

/**
 * 把面板路由挂到 Web 服务器上。
 *
 * 服务不在场时（headless profile）这段不执行，插件其余部分照常工作。
 *
 * 用 `webCtx.effect(...)` 而不是自己 `on('dispose')`：这是 DSH 内部挂路由的写法
 * （`packages/client/connection/lib/index.js:781` 就是 `webCtx.effect(() => webCtx.webServer.register(route), label)`）。
 * effect 把「注册」和「撤注册」配成一对，卸载时按逆序调 —— 重载再注册同一条路径
 * 就不会撞上 duplicate route。
 *
 * @param ctx - 插件上下文。
 * @returns 是否真的挂上了（测试用）。
 */
export function registerPanel(ctx) {
  let mounted = false

  ctx.inject(['webServer'], webCtx => {
    // 两条路由放进**同一个 effect**：注册是一对，撤销也得是一对。
    // `effect` 的 execute 返回值就是清理函数，卸载时由 Cordis 调（DSH 内部挂路由也这么写，
    // 见 `packages/client/connection/lib/index.js:781`）。
    //
    // `mounted` 的复位也交给这个清理函数 —— 别单独挂 `on('dispose')`：实测卸载后路由撤干净了，
    // 靠事件复位的那份标记却还是 true，测试于是「假绿」（codex 2026-11-30 指出）。
    //
    // 第二条注册失败（比如别人先占了 `/songline/state`）要自己把第一条撤掉再抛：
    // 半挂着的面板会一直占着 `/songline`，而报错已经过去了，事后很难看出是它。
    webCtx.effect(() => {
      const unregister = []
      const undo = () => {
        mounted = false
        for (const off of unregister.splice(0).reverse()) off()
      }
      try {
        // 页面用 prefix：`/songline` 和 `/songline/`（浏览器手打时很常带尾斜杠）都能打开。
        // 数据用 exact：webserver 先查 exact 表再查 prefix，所以 `/songline/state` 不会被页面那条吃掉。
        unregister.push(webCtx.webServer.register({ kind: 'prefix', path: BASE, handler: servePage }))
        unregister.push(webCtx.webServer.register({ kind: 'exact', path: `${BASE}/state`, handler: serveState }))
      } catch (error) {
        undo()
        throw error
      }
      mounted = true
      return undo
    }, 'songline: /songline 路由')
  })

  return { get mounted() { return mounted } }
}
