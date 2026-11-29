/**
 * 寄存器 / 小栈 / 队列的文件层。
 *
 * 三组东西共用一个底座：**一写一文件，只允许新建，不就地改**。写的时候先写
 * 临时文件再 rename，所以要么完整要么不存在。读的时候按 key 分组、按 ts 取最新。
 *
 * 设计说明见 README「数据放在哪」一节。
 * 这个文件只管「怎么读写」，不管「什么时候读写」—— 那是 brief.mjs 和 tools.mjs 的事。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 三组东西的根。宿主通过 `configureStore()` 设；别处不许写死路径。 */
let stateRoot = defaultStateRoot()

/**
 * 默认数据根：`<DSH_HOME>/state/registers`。`DSH_HOME` 缺省是 `~/.dsh`。
 * @returns 绝对路径。
 */
function defaultStateRoot() {
  const home = process.env.DSH_HOME?.trim()
  return join(home === undefined || home.length === 0 ? join(homedir(), '.dsh') : home, 'state', 'registers')
}

/**
 * 换数据根与时间策略。入口在 `attach()` 时调一次；文件层自己不读配置。
 *
 * `dataDir` 给空串 = **恢复默认根**，不是「保持上一次的值」—— 热重载时把这一项删掉，
 * 数据要真的回到 `<DSH_HOME>/state/registers`，不能继续写旧目录。
 *
 * @param input.dataDir - 数据根；空串或省略表示恢复默认。
 * @param input.focusTtlMinutes - `焦点` 的默认寿命（分钟）。
 * @param input.contextTtlMinutes - `现场` / `规矩` 的默认寿命（分钟）。
 * @param input.warnTtlDays - `坑` 的默认寿命（天）。
 * @param input.takenStaleMinutes - 认领超多少分钟提示「可能卡住」。
 * @param input.stackTtlDays - 空小栈的保留期（天），只用来标记「可清理」，不自动删。
 */
export function configureStore({
  dataDir,
  focusTtlMinutes,
  contextTtlMinutes,
  warnTtlDays,
  takenStaleMinutes: staleMinutes,
  stackTtlDays: stackDays,
  stackMarkDays: markDays,
} = {}) {
  stateRoot = typeof dataDir === 'string' && dataDir.trim().length > 0 ? dataDir.trim() : defaultStateRoot()
  ttlMinutes = { ...DEFAULT_TTL_MINUTES }
  takenStaleMinutes = DEFAULT_TAKEN_STALE_MINUTES
  stackTtlDays = DEFAULT_STACK_TTL_DAYS
  stackMarkDays = DEFAULT_STACK_MARK_DAYS
  if (Number.isFinite(focusTtlMinutes) && focusTtlMinutes > 0) ttlMinutes.focus = focusTtlMinutes
  if (Number.isFinite(contextTtlMinutes) && contextTtlMinutes > 0) ttlMinutes.context = contextTtlMinutes
  if (Number.isFinite(warnTtlDays) && warnTtlDays > 0) ttlMinutes.warn = warnTtlDays
  if (Number.isFinite(staleMinutes) && staleMinutes > 0) takenStaleMinutes = staleMinutes
  if (Number.isFinite(stackDays) && stackDays > 0) stackTtlDays = stackDays
  if (Number.isFinite(markDays) && markDays > 0) stackMarkDays = markDays
}

/**
 * 当前数据根。
 * @returns 绝对路径。
 */
export function getStateRoot() {
  return stateRoot
}

/** 进简报的五个语义槽（顺序就是简报里的顺序）。 */
export const SLOTS = ['焦点', '现场', '规矩', '卡住', '坑']

/** 命名槽的名字前缀。语义槽不许用这个前缀。 */
export const NAMED_PREFIX = 'v:'

/** 命名槽的活跃上限。满了只拦「新增」，更新已存在的活跃槽照常允许。 */
export const NAMED_CAP = 256

/** 队列的六个状态目录，名字就是状态。 */
export const QUEUE_STATES = ['pending', 'taken', 'done', 'stale', 'bad', 'archive']

/**
 * 配置的默认值。`configureStore` 每次都先恢复到这一份，再按调用方给的值覆盖 ——
 * 这样热重载时把某个字段删掉，它真的会回到默认，而不是沿用上一次的旧值。
 */
const DEFAULT_TTL_MINUTES = { focus: 120, context: 1440, warn: 10080 }
const DEFAULT_TAKEN_STALE_MINUTES = 120

/** 空小栈（没有未弹帧）的默认保留期，天。过了这条线就自动删。 */
const DEFAULT_STACK_TTL_DAYS = 7

/** 空小栈过多少天开始标记「可清理」，天。标记只是提示，不删。 */
const DEFAULT_STACK_MARK_DAYS = 1

/**
 * 各槽的默认寿命（分钟），`Config` 可覆盖；`until` 显式给了就再覆盖它。
 *
 * 为什么是配置而不是常量：跑一周就过期的「焦点」和「坑」留多久，
 * 不同部署的判断不一样。默认值保持原样，改的是「能不能调」。
 */
let ttlMinutes = { ...DEFAULT_TTL_MINUTES }

/** 认领超过多少分钟算「可能卡住」。简报、指纹、配置校验共用这一个值。 */
let takenStaleMinutes = DEFAULT_TAKEN_STALE_MINUTES

/** 空小栈的保留期，天。`configureStore` 覆盖。 */
let stackTtlDays = DEFAULT_STACK_TTL_DAYS

/** 空小栈开始标记「可清理」的天数。`configureStore` 覆盖。 */
let stackMarkDays = DEFAULT_STACK_MARK_DAYS

/**
 * 空小栈留多久（毫秒）—— 过了这一条就**自动删**。面板和 `reg_check` 都用它，只有一处口径。
 * @returns 毫秒数。
 */
export function stackTtlMs() {
  return stackTtlDays * 24 * 60 * 60 * 1000
}

/**
 * 空小栈过多久开始标记「可清理」（毫秒）。只标记，不删。
 * @returns 毫秒数。
 */
export function stackMarkMs() {
  return stackMarkDays * 24 * 60 * 60 * 1000
}

/**
 * 某个槽的默认寿命。
 * @param slot - 槽名。
 * @returns 毫秒；`Infinity` 表示永不过期（`卡住` 就是这样）。
 */
export function ttlFor(slot) {
  if (slot === '卡住') return Number.POSITIVE_INFINITY
  if (slot === '焦点') return ttlMinutes.focus * 60 * 1000
  if (slot === '坑') return ttlMinutes.warn * 24 * 60 * 60 * 1000
  return ttlMinutes.context * 60 * 1000
}

/**
 * 认领多久算可能卡住（毫秒）。
 * @returns 毫秒数。
 */
export function takenStaleMs() {
  return takenStaleMinutes * 60 * 1000
}

// ---------------------------------------------------------------- 小工具

const pad = (n, width = 2) => String(n).padStart(width, '0')

/**
 * 本地时区的 ISO 8601，带偏移量 —— 跟方案里的示例同格式，人看的时候不用换算。
 * @param date - 要格式化的时刻，默认现在。
 * @returns 形如 `2026-11-29T17:05:12.123+08:00`。
 */
export function localIso(date = new Date()) {
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * 文件名前缀里的时刻：`20261129T170512-123`。按字符串排序即可按时间排序。
 * @param date - 要编码的时刻，默认现在。
 * @returns 可以直接拼进文件名的片段。
 */
function stamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
    + `-${pad(date.getMilliseconds(), 3)}`
}

/**
 * 4 位随机后缀。同毫秒两个写者也不会撞名。
 * @returns 十六进制串。
 */
function nonce() {
  return randomBytes(2).toString('hex')
}

/**
 * 文件名安全化。
 *
 * 命名槽的名字是 `v:xxx`，而**冒号在 Windows 文件名里是保留字符** —— 它不是报错，
 * 而是被当成 NTFS 的「备用数据流」：`writeFileSync` 会「成功」，写进去的却是一个
 * 空的主体文件加一条 ADS，紧接着 `rename` 找不到目标就抛 `EINVAL`（2026-11-29 自测撞上，
 * 留下一个 0 字节的残片）。中文、字母、数字留着，其余一律换成下划线。
 *
 * 槽的原始名字仍然存在记录体的 `key` 字段里，读取按 `key` 分组 —— 文件名被改写过
 * 不影响正确性，只是目录里看到的名字跟槽名不完全一样。
 *
 * @param name - 槽名。
 * @returns 可以安全拼进文件名的字符串。
 */
function fileSafe(name) {
  return name.replace(/[^\p{Letter}\p{Number}-]/gu, '_')
}

/**
 * 确保目录在。月目录不预建，第一次写的时候现建 —— 否则空月份会堆一堆空目录。
 * @param dir - 目标目录。
 */
function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/**
 * 原子写一个文件：先写 `.tmp`，再 rename 覆盖。中途被杀不会留下半截 JSON。
 * @param path - 目标文件。
 * @param value - 要写入的值，会被 JSON 序列化成一行。
 */
function writeJson(path, value) {
  ensureDir(join(path, '..'))
  // 临时名带 pid 和随机串：寄存器文件名本来就带 nonce 不会撞，但队列的 `taken/`、`done/`
  // 目标路径是**固定**的，同一条被两次写就会撞同一个 `.tmp`，后一个把前一个盖掉。
  const temp = `${path}.${process.pid}-${nonce()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value)}\n`, 'utf8')
  renameSync(temp, path)
}

/**
 * 读一个 JSON 文件；解析不了就返回 `undefined`，让调用方跳过并计数。
 * @param path - 文件路径。
 * @returns 解析结果，或 `undefined`。
 */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 列出目录下的 `.json` 文件名（不递归）；目录不存在就是空数组。
 *
 * 导出是因为 `tools.mjs` 的自检要扫全部月份目录，它需要的正是这一份逻辑 ——
 * 同样的「列目录 + 过滤后缀 + 吞异常」写两遍迟早会漂。
 *
 * @param dir - 目录。
 * @returns 文件名列表。
 */
export function listFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name)
  } catch {
    return []
  }
}

/** 本月和上月的 `YYYY-MM`，读取只扫这两层。 */
function recentMonths(now = new Date()) {
  const one = new Date(now.getFullYear(), now.getMonth(), 1)
  const zero = new Date(now.getFullYear(), now.getMonth() - 1, 1)
  const label = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`
  return [label(one), label(zero)]
}

// ---------------------------------------------------------------- 寄存器

/**
 * 写一条寄存器记录。永远新建文件，绝不改旧的。
 * @param input.slot - 槽名：五个语义槽之一，或 `v:` 开头的命名槽。
 * @param input.value - 槽的值；`null` 表示清除（记一条 `del: true`）。
 * @param input.by - 写它的会话 id。
 * @param input.exp - 显式过期时刻（ISO）；不给就按槽的默认寿命（`ttlFor`）算。
 * @returns 写出来的文件路径。
 */
export function writeRegister({ slot, value, by, exp }) {
  const now = new Date()
  const deadline = value === null ? localIso(now) : exp ?? expiryFor(slot, now)

  // 写成先建壳再按条件补字段，不用 `...cond ? a : b` —— 那个得读两遍才确定 `...` 管到哪。
  const record = { ts: localIso(now), key: slot, by }
  if (value === null) {
    record.del = true
  } else {
    record.value = value
  }
  // `卡住` 只靠显式解除，压根不写过期时间 —— 别给它编一个「一年后」的假期限。
  if (deadline !== undefined) record.exp = deadline

  const path = join(getStateRoot(), 'registers', recentMonths(now)[0], `${stamp(now)}-${fileSafe(slot)}-${nonce()}.json`)
  writeJson(path, record)
  return path
}

/**
 * 这个槽该什么时候过期。
 * @param slot - 槽名。
 * @param now - 当前时刻。
 * @returns ISO 时间；`undefined` 表示永不过期（`卡住` 就是这样）。
 */
function expiryFor(slot, now) {
  const ttl = ttlFor(slot)
  if (!Number.isFinite(ttl)) return undefined
  return localIso(new Date(now.getTime() + ttl))
}

/**
 * 读全部寄存器：每个 key 取最新一条，并标出哪些已经过期。
 *
 * 过期**不隐藏**（`坑` 是唯一例外，7 天后整条不显示），因为「三小时前我在这件事上」
 * 比「无焦点」有用得多。过期只是「不再当作当前有效值」。
 *
 * @param now - 当前时刻，测试用。
 * @returns `{ slots, named, expired, broken, otherWriter }`。
 */
export function readRegisters(now = new Date()) {
  const latest = new Map()
  /** key → 写过它的会话 id 集合。用来判断「另一会话也写过」。 */
  const writers = new Map()
  let broken = 0

  for (const month of recentMonths(now)) {
    const dir = join(getStateRoot(), 'registers', month)
    for (const name of listFiles(dir)) {
      const record = readJson(join(dir, name))
      if (record === undefined || typeof record.key !== 'string' || typeof record.ts !== 'string') {
        broken += 1
        continue
      }
      // 先解析再比。`Date.parse` 碰到坏 ts 会返回 NaN，而 NaN 跟谁比都是 false ——
      // 结果是「谁先读到谁赢」，脏数据能静默把后面那条正确记录挤掉，两头都查不出来。
      const stamp = Date.parse(record.ts)
      if (!Number.isFinite(stamp)) {
        broken += 1
        continue
      }

      if (typeof record.by === 'string') {
        if (!writers.has(record.key)) writers.set(record.key, new Set())
        writers.get(record.key).add(record.by)
      }
      const previous = latest.get(record.key)
      if (previous === undefined || stamp > Date.parse(previous.ts)) {
        latest.set(record.key, record)
      }
    }
  }

  const slots = {}
  const named = {}
  const expired = new Set()
  let otherWriter

  for (const [key, record] of latest) {
    const isNamed = key.startsWith(NAMED_PREFIX)
    if (!isNamed && !SLOTS.includes(key)) continue

    // 只关心「焦点是不是别人写的」—— 简报只有焦点这一段用得上它。
    // 别的槽被两个会话写过不算异常，不该让焦点行替它背锅。
    // 记的是写者本身（会话 id），brief 那边好据此判断「是不是我」。
    if (key === '焦点' && (writers.get(key)?.size ?? 0) > 1) otherWriter = record.by

    const dead = record.del === true || isExpired(record, now)
    if (dead) expired.add(key)
    // `坑` 过期就整条不显示 —— 那时它要么已经升级进 AGENTS.md，要么本来就不该留。
    if (key === '坑' && isExpired(record, now)) continue
    if (record.del === true) continue

    if (isNamed) named[key] = record
    else slots[key] = record
  }

  return { slots, named, expired, broken, otherWriter }
}

/**
 * 这条记录过期了吗。
 * @param record - 寄存器记录。
 * @param now - 当前时刻。
 * @returns 是否已过 `exp`。
 */
export function isExpired(record, now = new Date()) {
  if (typeof record.exp !== 'string') return false
  const t = Date.parse(record.exp)
  return Number.isFinite(t) && t <= now.getTime()
}

/**
 * 命名槽当前有多少个「活跃」（未过期）的。
 * @param named - `readRegisters` 返回的命名槽。
 * @param now - 当前时刻。
 * @returns 活跃数量。
 */
export function activeNamedCount(named, now = new Date()) {
  let count = 0
  for (const record of Object.values(named)) {
    if (!isExpired(record, now)) count += 1
  }
  return count
}

// ---------------------------------------------------------------- 队列

/** 认领超过这么久还不动的，算「可能卡住了」。指纹和简报都用 `takenStaleMs()`，这里不再另存一份。 */

/**
 * 校验队列条目 id 能不能安全拼进文件路径。
 *
 * `queue_done({ id: '..\\..\\registers\\2026-11\\x' })` 这种输入，`join` 会把它规范化到
 * `state\registers\2026-11\x.json` —— 于是读到一个真实的寄存器记录、写成 done 条目、
 * 再把原文件删掉。一条带 `..` 的 id 就能删掉一条真数据。
 *
 * id 本来是本插件自己生成的，但工具参数来自模型，不能假定干净。
 *
 * @param id - 条目 id。
 * @throws 空串、含路径分隔符、含 Windows 保留字符、或就是 `.` / `..` 时。
 */
function assertSafeId(id) {
  if (typeof id !== 'string' || id.trim().length === 0) {
    throw new Error('队列条目 id 必须是非空字符串')
  }
  if (id === '.' || id === '..' || /[\\/:*?"<>|]/.test(id)) {
    throw new Error(`队列条目 id 不能含路径字符：${JSON.stringify(id)}`)
  }
}

/**
 * 投一条队列事件。
 * @param input.id - 条目 id；不给就按时间生成。
 * @param input.from - 谁托的：会话 id 或组件名。必填。
 * @param input.kind - 事件类型，比如 `handoff` / `finding` / `reminder`。
 * @param input.title - 一句话标题。
 * @param input.detail - 展开说明，可选。
 * @param input.deadline - 期望完成日期，可选。
 * @returns 写出来的文件路径。
 */
export function addQueueEntry({ id, from, kind, title, detail, deadline }) {
  const now = new Date()
  const entry = {
    id: id ?? `${stamp(now)}-${nonce()}`,
    from,
    kind,
    title,
    ...detail === undefined ? {} : { detail },
    ts: localIso(now),
    ...deadline === undefined ? {} : { deadline },
  }
  const path = join(getStateRoot(), 'queue', 'pending', `${entry.id}.json`)
  writeJson(path, entry)
  return path
}

/**
 * 读队列的某个状态目录，按时间升序（最老的在前）。
 * @param state - `pending` / `taken` / `done` / `stale` / `bad` / `archive`。
 * @returns 条目数组；解析不了的记进 `broken`。
 */
export function readQueueState(state) {
  const dir = join(getStateRoot(), 'queue', state)
  const entries = []
  let broken = 0
  for (const name of listFiles(dir)) {
    const path = join(dir, name)
    const entry = readJson(path)
    if (entry === undefined) {
      broken += 1
      continue
    }
    entries.push({ ...entry, path, ageMs: ageOf(path, entry) })
  }
  entries.sort((a, b) => Date.parse(a.ts ?? 0) - Date.parse(b.ts ?? 0))
  return { entries, broken }
}

/**
 * 条目多久没动了。`taken/` 里的条目看认领时刻，其余看写入时刻；都没有就退回文件 mtime。
 *
 * 认领时刻必须优先：`rename` 不改 mtime，`ts` 也是认领之前写下的 —— 拿它们算
 * 「认领多久了」会得出 0，「认领超 2 小时」的提醒就永远不会触发。
 *
 * @param path - 文件路径。
 * @param entry - 条目内容。
 * @returns 毫秒数。
 */
function ageOf(path, entry) {
  const own = Date.parse(entry.takenAt ?? entry.ts ?? '')
  if (Number.isFinite(own)) return Date.now() - own
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 认领一条：从 `pending/` 改名到 `taken/`，并写上 `takenAt`。
 *
 * `rename` 不会更新 mtime，所以「认领满 2 小时要提醒」这个判断不能靠文件系统时间 ——
 * 只能自己记。`taken/` 里的文件只有一个持有者，就地改不违反「只新建不就地改」的约定。
 *
 * @param id - 条目 id；不给就取最老的一条。
 * @returns 认领到的条目，或 `undefined`（没得认）。
 */
export function takeQueueEntry(id) {
  if (id !== undefined) assertSafeId(id)

  const { entries } = readQueueState('pending')
  const target = id === undefined ? entries[0] : entries.find(entry => entry.id === id)
  if (target === undefined) return undefined

  const from = join(getStateRoot(), 'queue', 'pending', `${target.id}.json`)
  const to = join(getStateRoot(), 'queue', 'taken', `${target.id}.json`)
  ensureDir(join(getStateRoot(), 'queue', 'taken'))
  try {
    renameSync(from, to)
  } catch (error) {
    // 两个会话同时认领同一条：后到的那个拿到 ENOENT，按约定就是「跳过」，不是错。
    if (error?.code === 'ENOENT') return undefined
    throw error
  }

  const claimed = { ...target, takenAt: localIso() }
  delete claimed.path
  delete claimed.ageMs
  writeJson(to, claimed)
  return claimed
}

/**
 * 完成一条：从 `taken/`（或 `pending/`）挪到 `done/`，可以带一句做完了什么。
 * @param id - 条目 id。
 * @param note - 完成说明，可选。
 * @returns 完成后的条目，或 `undefined`（没这条）。
 */
export function completeQueueEntry(id, note) {
  assertSafeId(id)

  for (const state of ['taken', 'pending']) {
    const path = join(getStateRoot(), 'queue', state, `${id}.json`)
    const entry = readJson(path)
    if (entry === undefined) continue
    const done = { ...entry, ...note === undefined ? {} : { note }, doneAt: localIso() }
    writeJson(join(getStateRoot(), 'queue', 'done', `${id}.json`), done)
    rmSync(path, { force: true })
    return done
  }
  return undefined
}

/**
 * 把认领的条目退回 `pending/`（人工确认原会话已停、事没做完时才用）。
 * @param id - 条目 id。
 * @returns 退回去的条目，或 `undefined`。
 */
export function releaseQueueEntry(id) {
  assertSafeId(id)

  const path = join(getStateRoot(), 'queue', 'taken', `${id}.json`)
  const entry = readJson(path)
  if (entry === undefined) return undefined
  const released = { ...entry }
  delete released.takenAt
  writeJson(join(getStateRoot(), 'queue', 'pending', `${id}.json`), released)
  rmSync(path, { force: true })
  return released
}

// ---------------------------------------------------------------- 小栈

/**
 * 某个会话的小栈目录。会话 id 直接当目录名，天然隔离。
 * @param sessionId - 会话 id。
 * @returns 目录路径。
 */
function stackDir(sessionId) {
  return join(getStateRoot(), 'stack', 'small', sessionId)
}

/**
 * 压帧。
 * @param sessionId - 会话语 id。
 * @param frames - 一句话或多句话。
 * @returns 压进去的帧（带 depth）。
 */
export function pushStack(sessionId, frames) {
  const dir = stackDir(sessionId)
  ensureDir(dir)

  const existing = readStack(sessionId).frames
  // 从「当前最深的帧」往上接，而不是拿帧数当深度 —— 弹过几次之后两者就不一样了，
  // 拿帧数接会给新帧一个跟旧帧重号的 depth，排序立刻乱。
  const topDepth = existing.reduce((max, frame) => Math.max(max, frame.depth ?? 0), 0)

  const pushed = []
  for (const what of frames) {
    // 同名照压，不去重：栈的语义就是允许同一件事出现多次。
    // 递归展开时尤其常见 —— 两个不同的父问题可能都要「把 1 号盘从 A 搬到 C」，
    // 那不是「绕了」，那是栈上真实存在的两个位置。以前按内容去重，
    // 会在压三条时静默吞掉一条，栈少一截而调用方以为压满了（2026-11-29 实测）。
    const now = new Date()
    const frame = {
      id: `${stamp(now)}-${nonce()}`,
      what,
      ts: localIso(now),
      depth: topDepth + pushed.length + 1,
    }
    writeJson(join(dir, `${frame.id}.json`), frame)
    pushed.push(frame)
  }
  return pushed
}

/**
 * 读某个会话的小栈，按深度降序（顶帧在前）。
 * @param sessionId - 会话 id。
 * @returns `{ frames, duplicated, broken }`；`broken` 是读不出来、被跳过的帧数。
 */
export function readStack(sessionId) {
  const dir = stackDir(sessionId)
  const frames = []
  let broken = 0
  for (const name of listFiles(dir)) {
    const frame = readJson(join(dir, name))
    if (frame === undefined || typeof frame.what !== 'string') {
      // 直接 continue 的话，坏帧就无声无息地消失了：层数变小，简报照常报「2 层」。
      // 这里数一笔，让上层至少能说一句「另有 n 帧读不出来」。
      broken += 1
      continue
    }
    frames.push(frame)
  }
  frames.sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0))
  const seen = new Set()
  let duplicated = 0
  for (const frame of frames) {
    if (seen.has(frame.what)) duplicated += 1
    seen.add(frame.what)
  }
  // `broken` 必须一起返回：`fingerprint` 拿它算「另有 n 帧读不出来」那一句，
  // 状态面板拿它标「这个小栈坏了」。只返回 frames 的话，读坏的帧就等于静默消失 ——
  // 层数变小，简报照常报「2 层」，谁都看不出来（2026-11-30 codex 复核指出实现与注释不符）。
  return { frames, duplicated, broken }
}

/**
 * 弹顶帧：挪进 `popped/`，可以带一句为什么弹。
 * @param sessionId - 会话 id。
 * @param note - 弹掉的说明，可选。
 * @returns 弹掉的帧，或 `undefined`（栈是空的）。
 */
export function popStack(sessionId, note) {
  const { frames } = readStack(sessionId)
  const top = frames[0]
  if (top === undefined) return undefined

  const dir = stackDir(sessionId)
  const popped = join(dir, 'popped')
  ensureDir(popped)
  writeJson(join(popped, `${top.id}.json`), { ...top, ...note === undefined ? {} : { note }, poppedAt: localIso() })
  rmSync(join(dir, `${top.id}.json`), { force: true })
  return top
}

/**
 * 判一个会话的小栈目录：能删吗、为什么。
 *
 * 这是**唯一**一份判定逻辑 —— `scanPrunableStacks`（只读预览）和 `pruneStacks`（真删）
 * 都走它。两处各写一套，迟早出现「预览说不该删、真删却删了」。
 *
 * ## 两条全中才算能删（缺一条就留）
 *
 * 1. 顶层和 `popped/` 里所有帧文件的 mtime **都早于**删除线；
 * 2. 读盘干净：只认 `*.json` 文件和 `popped/` 目录。出现坏帧、`.tmp` 残留、链接或
 *    别的目录一律跳过并报出来 —— 那说明有人绕过这个插件在写，清理不该替它擦屁股。
 *
 * ## 未弹帧不豁免，只报数
 *
 * 顶层还压着几帧，说明那件事没想完。但「没想完」不是免死牌（2026-11-30 主人定的口径：
 * 1 天标记、7 天照删）—— 帧数只进 `frames` 和 reason 文案，删除线照算。
 * 真删的时候要把「丢了 N 帧」写进日志（`pruneStacks` 的返回值带着 `frames`）。
 *
 * ## 会话日志查不到，不作为判据
 *
 * 「这个会话 id 在 `~/.dsh/sessions` 里查不到」听上去像铁证，但那份日志本身也会被归档
 * 或清理，拿它当删除依据等于把「日志没了」判成「栈没用了」。它只适合当提示。
 *
 * @param sessionId - 会话 id（就是目录名）。
 * @param now - 当前时刻。
 * @param ttlMs - 删除线（毫秒）。
 * @param markMs - 标记线（毫秒）。
 * @returns `{ sessionId, verdict, reason, lastWrite, popped, frames }`；
 *   verdict 取 `empty`（空目录）/ `fresh`（没到标记线）/ `marked`（过了标记线）/
 *   `expired`（过了删除线）/ `skip`（读盘不干净，一律不动）；
 *   `frames` 是顶层还没弹的帧数（0 表示空的），`popped` 是 `popped/` 里的归档帧数。
 */
function judgeStack(sessionId, now, ttlMs, markMs) {
  const dir = join(getStateRoot(), 'stack', 'small', sessionId)
  const skip = reason => ({ sessionId, verdict: 'skip', reason, lastWrite: null, popped: 0, frames: null })

  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return skip(`目录读不出来：${error?.message ?? error}`)
  }

  const foreign = entries.filter(entry => !(entry.isFile() && entry.name.endsWith('.json')) && entry.name !== 'popped')
  if (foreign.length > 0) {
    return skip(`有陌生条目（${foreign.slice(0, 3).map(entry => entry.name).join('、')}），像是有人绕过插件在写`)
  }

  // 顶层还压着几帧，只记账，不挡清理：那几帧会跟着目录一起没了，所以要报出来。
  const frameFiles = entries.filter(entry => entry.isFile())
  const frames = frameFiles.length

  let poppedNames = []
  if (entries.some(entry => entry.name === 'popped')) {
    try {
      poppedNames = readdirSync(join(dir, 'popped'), { withFileTypes: true })
    } catch (error) {
      return skip(`popped 读不出来：${error?.message ?? error}`)
    }
    const bad = poppedNames.filter(entry => !(entry.isFile() && entry.name.endsWith('.json')))
    if (bad.length > 0) {
      return skip(`popped/ 里有不是帧的东西（${bad.slice(0, 3).map(entry => entry.name).join('、')}）`)
    }
  }

  let latest = 0
  for (const path of [
    ...frameFiles.map(file => join(dir, file.name)),
    ...poppedNames.map(file => join(dir, 'popped', file.name)),
  ]) {
    try {
      const stamp = statSync(path).mtimeMs
      if (stamp > latest) latest = stamp
    } catch (error) {
      return skip(`帧文件 stat 失败：${error?.message ?? error}`)
    }
  }

  // 空目录（连 popped 都是空的）：判断不了「最后动过」，就不动它。
  if (latest === 0) return { sessionId, verdict: 'empty', reason: '空目录，没有可判断的写入时刻', lastWrite: null, popped: 0, frames }

  const lastWrite = localIso(new Date(latest))
  const age = now.getTime() - latest
  const popped = poppedNames.length
  const frameNote = frames > 0 ? `，还有 ${frames} 帧没弹` : ''
  if (age <= markMs) return { sessionId, verdict: 'fresh', reason: `最近写入 ${lastWrite}${frameNote}`, lastWrite, popped, frames }
  if (age <= ttlMs) {
    return { sessionId, verdict: 'marked', reason: `最近写入 ${lastWrite}，过了标记线、没到删除线${frameNote}`, lastWrite, popped, frames }
  }
  return {
    sessionId,
    verdict: 'expired',
    reason: `最近写入 ${lastWrite}，超过 ${Math.round(ttlMs / 86400000)} 天${frameNote}`,
    lastWrite,
    popped,
    frames,
  }
}

/**
 * 扫一遍所有会话小栈，分档：标记级 / 删除级 / 保留 / 读不了。
 *
 * `kept` 里既有没有帧的空壳，也有「还压着帧、只是还没到期」的会话 —— 两种情况都还没到
 * 该动的时刻，区别看各自的 `frames`。
 *
 * **只读**：这个函数不删任何东西，删除走 `pruneStacks`。
 *
 * @param now - 当前时刻，测试用。
 * @returns `{ markDays, ttlDays, marked, expired, kept, skipped }`。
 */
export function scanPrunableStacks(now = new Date()) {
  const ttlMs = stackTtlMs()
  const markMs = stackMarkMs()
  const result = {
    markDays: Math.round(markMs / 86400000),
    ttlDays: Math.round(ttlMs / 86400000),
    marked: [],
    expired: [],
    kept: [],
    skipped: [],
  }

  let names
  try {
    names = readdirSync(join(getStateRoot(), 'stack', 'small'), { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    // 还没人用过小栈 —— 不是问题，也没什么可清的。
    return result
  }

  for (const sessionId of names) {
    const verdict = judgeStack(sessionId, now, ttlMs, markMs)
    if (verdict.verdict === 'skip') result.skipped.push(verdict)
    else if (verdict.verdict === 'expired') result.expired.push(verdict)
    else if (verdict.verdict === 'marked') result.marked.push(verdict)
    else result.kept.push(verdict)
  }

  return result
}

/**
 * 真删过期的会话小栈（**不管还剩几帧没弹**）。**唯一会删小栈的地方。**
 *
 * 删除前对每个目录**再判一次**：扫描与删除之间隔着若干次读盘，万一这会儿有人又往里写了帧，
 * 第一次的判定就不作数了 —— 宁可这一轮不删，也不能删掉刚写进去的东西。
 * 删掉的条目里带着 `frames`（没弹的帧数）与 `popped`（归档帧数），调用方要把它写进日志。
 *
 * @param now - 当前时刻，测试用。
 * @returns `{ removed, skipped, scan }`；`removed` 是删掉的目录（带当时的判定），
 *   `skipped` 是删前复核发现不该删或删不掉的。
 */
export function pruneStacks(now = new Date()) {
  const ttlMs = stackTtlMs()
  const markMs = stackMarkMs()
  const scan = scanPrunableStacks(now)
  const removed = []
  // 扫描阶段就判定「不能碰」的，也算「这次没清」—— 日志里要能回答「那个目录为什么还在」。
  const skipped = [...scan.skipped]

  for (const item of scan.expired) {
    const again = judgeStack(item.sessionId, now, ttlMs, markMs)
    if (again.verdict !== 'expired') {
      skipped.push({ sessionId: item.sessionId, reason: `删前复核变了：${again.reason}` })
      continue
    }
    try {
      rmSync(join(getStateRoot(), 'stack', 'small', item.sessionId), { recursive: true, force: true })
      removed.push(again)
    } catch (error) {
      skipped.push({ sessionId: item.sessionId, reason: `删不掉：${error?.message ?? error}` })
    }
  }

  return { removed, skipped, scan }
}

// ---------------------------------------------------------------- 指纹

/**
 * 状态指纹：**只覆盖会改变简报内容的东西**，不含任何随时间自然变化的文本。
 *
 * 简报第一行带生成时间、各行带「几分钟前」，拿渲染结果去比等于永远判定「变了」，
 * 每轮都重注入一次 —— 去重就废了。所以比这一串。
 *
 * @param input.registers - `readRegisters` 的结果。
 * @param input.queue - `pending` 与 `taken` 的读结果。
 * @param input.stack - `readStack` 的结果。
 * @param input.memory - `memory/recent` 最近三天文件的 mtime。
 * @param input.todos - `todos/` 最新快照的文件名。
 * @returns 稳定的字符串。
 */
export function fingerprint({ registers, queue, stack, memory, todos }) {
  const slotPart = Object.entries(registers.slots)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => `${key}@${record.ts}`)
    .join(',')
  // 命名槽也要带 ts：只拼 key 名的话，「更新一个已经存在的命名槽」指纹不变，
  // 简报就不会刷新 —— 2026-11-29 的端到端自测里第二次跑才露出来。
  const namedPart = Object.entries(registers.named)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, record]) => `${key}@${record.ts}`)
    .join(',')
  const expiredPart = [...registers.expired].sort().join(',')
  const pendingPart = queue.pending.map(entry => entry.id).join(',')
  // 认领时刻要进指纹，**「已超 2 小时」这个状态也要** —— 否则简报该多一句
  // 「认领超 2 小时 N 条」的那一刻，指纹没变，这一轮就不重注入，那条提醒永远出不来。
  const takenPart = queue.taken
    .map(entry => `${entry.id}@${entry.takenAt ?? ''}@${(entry.ageMs ?? 0) > takenStaleMs() ? '!' : ''}`)
    .join(',')
  const stackPart = stack.frames.map(frame => frame.id).join(',')
  // 坏记录的数量也要进指纹：它一变，简报该多（或少）一句「另有 n 条读不出来」，
  // 而 frames、slots 一个都没动的时候，上面那几部分全是原样 —— 不带上就永远刷不出来。
  const brokenPart = `${registers.broken ?? 0}/${stack.broken ?? 0}`
  return [
    `s:${slotPart}`,
    `n:${namedPart}`,
    `x:${expiredPart}`,
    `p:${pendingPart}`,
    `t:${takenPart}`,
    `k:${stackPart}`,
    `b:${brokenPart}`,
    `m:${memory}`,
    `d:${todos}`,
  ].join('|')
}
