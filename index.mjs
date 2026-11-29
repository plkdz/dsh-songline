/**
 * 入口（薄壳）。
 *
 * ## 为什么要有这一层
 *
 * Web profile 的 `cordis.patch.yml` 是热加载的：碰一下那个文件，loader 会把插件
 * disposed 再 plugin loaded。但 **「重新 apply 插件」不等于「重新加载模块」** ——
 * Node 的 ESM 缓存按 URL 记，同一个路径第二次 import 拿到的还是第一次那个模块对象，
 * 于是 `apply` 重跑了、里面的代码却还是老的（2026-11-29 在 Windows Web profile 上实测）。
 *
 * 解法是把实现挪进 `impl.mjs`，这里用**带时间戳的 query** 去 import 它 —— URL 每次都
 * 不同，缓存自然绕开，重载时拿到的就是磁盘上的当前版本。
 *
 * 代价：反复重载会在进程里留下多份模块实例。开发期可接受，一份 `.mjs` 就几百 KB。
 * 另外文件头的这段解释也有一个用处：半年后看到「入口这么薄、实现另开一个文件」，
 * 不至于以为是谁偷懒没写完。
 */

/** Cordis 插件名，loader 诊断里用它。 */
export const name = 'songline'

/** 读侧要 agent 注册表，写侧要工具表。壳自己不干活，只把这两个服务交出去。 */
export const inject = ['agents', 'tools']

/** 配置字段的默认值。schema 和实现里的回退值共用这一份，不许各写一遍。 */
const DEFAULTS = {
  workspaces: [],
  dataDir: '',
  briefLines: 28,
  focusChars: 200,
  focusTtlMinutes: 120,
  contextTtlMinutes: 1440,
  warnTtlDays: 7,
  takenStaleMinutes: 120,
  panel: true,
  stackTtlDays: 7,
  stackMarkDays: 1,
}

/** 配置字段名集合，用来拦拼错的键。 */
const FIELDS = Object.keys(DEFAULTS)

/**
 * 校验一个配置字段。
 * @param field - 字段名。
 * @param value - 用户给的值。
 * @returns 问题描述，或 `undefined`（合法）。
 */
function validateField(field, value) {
  if (field === 'workspaces') {
    // 空白项要在这一层拦掉：放过去会被实现过滤成空数组，等于「一个也不限」，
    // 凭空对所有工作区注入 —— 那是配置写错，不是配置命中。
    const ok = Array.isArray(value)
      && value.every(item => typeof item === 'string' && item.trim().length > 0)
    return ok ? undefined : { message: 'expected an array of non-empty strings' }
  }
  if (field === 'dataDir') {
    return typeof value === 'string' ? undefined : { message: 'expected string' }
  }
  if (field === 'panel') {
    return typeof value === 'boolean' ? undefined : { message: 'expected boolean' }
  }
  if (field === 'briefLines' || field === 'focusChars'
    || field === 'focusTtlMinutes' || field === 'contextTtlMinutes'
    || field === 'warnTtlDays' || field === 'takenStaleMinutes'
    || field === 'stackTtlDays' || field === 'stackMarkDays') {
    return Number.isInteger(value) && value > 0 ? undefined : { message: 'expected a positive integer' }
  }
  return { message: `unknown field ${JSON.stringify(field)}` }
}

/**
 * 配置 schema，用运行时的标准 `~standard` 形式。
 *
 * 为什么不用 `@deepseek-ai/schemastery`：外置 bundle 从 profile 之外加载，解析不到裸包名；
 * 官方示例插件（dsh-think-zh）同样用 `~standard` 接口把校验交给 Loader。校验会补齐每个
 * 默认值，一个字段一条问题。
 */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-songline',
    /**
     * 校验并补默认值。
     * @param input - 用户配置（可能为空）。
     * @returns 校验后的完整配置，或问题列表。
     */
    validate(input) {
      const raw = input ?? {}
      if (typeof raw !== 'object' || Array.isArray(raw)) {
        return { issues: [{ message: 'expected an object' }] }
      }
      const issues = []
      const value = { ...DEFAULTS }
      for (const field of FIELDS) {
        if (raw[field] === undefined) continue
        const issue = validateField(field, raw[field])
        if (issue === undefined) value[field] = raw[field]
        else issues.push({ message: issue.message, path: [field] })
      }
      for (const field of Object.keys(raw)) {
        if (!FIELDS.includes(field)) issues.push({ message: 'unknown field', path: [field] })
      }
      return issues.length > 0 ? { issues } : { value }
    },
  },
}

/**
 * 把当前的 `impl.mjs` 挂到 ctx 上。
 *
 * `apply` 可以是 async，Cordis 会等它 —— 动态 import 正好需要一个 await 的位置。
 *
 * @param ctx - 插件上下文。
 * @param config - Loader 校验过的配置。
 */
export async function apply(ctx, config) {
  const impl = await import(`./impl.mjs?v=${Date.now()}`)
  await impl.attach(ctx, config ?? DEFAULTS)
}
