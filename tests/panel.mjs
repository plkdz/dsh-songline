// 状态面板验收：数据面 + 路由注册 + 两段响应。
//
//   node tests/panel.mjs
//
// 面板最容易出的两类错都「不报错」：一是把空槽 / 过期槽读歪（页面上一片空白，
// 谁也不报警），二是路由注册了却没撤干净（patch 热加载时第二次注册同一条路径直接抛，
// 表现成「改一下配置整个插件就没了」）。两条都用用例钉住。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  addQueueEntry,
  configureStore,
  popStack,
  pushStack,
  writeRegister,
} from '../store.mjs'
import { collectPanelState, registerPanel } from '../panel.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-panel-'))
configureStore({ dataDir })

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }

// ---------------------------------------------------------------- 空数据面
{
  const state = collectPanelState()
  check('五槽齐全且顺序固定', state.registers.slots.map(s => s.key).join(',') === '焦点,现场,规矩,卡住,坑')
  check('没有数据时五个槽都标 empty', state.registers.slots.every(s => s.empty === true))
  check('没有命名槽时是空数组', state.registers.named.length === 0)
  check('队列各态都是空数组', ['pending', 'taken', 'done', 'stale', 'bad']
    .every(k => Array.isArray(state.queue[k]) && state.queue[k].length === 0))
  check('stateRoot 指向配置的临时目录', state.stateRoot === dataDir)
}

// ---------------------------------------------------------------- 寄存器
writeRegister({ slot: '焦点', value: { task: '看面板', next: '刷新一页' }, by: 'session-a' })
writeRegister({ slot: '焦点', value: { task: '后来这条该赢', next: '不刷新' }, by: 'session-b' })
writeRegister({ slot: '坑', value: [{ what: '上一版忘了撤路由', fix: '用 dispose' }], by: 'session-a' })
writeRegister({ slot: 'v:面板口径', value: { 轮询: '1s' }, by: 'session-a' })
writeRegister({ slot: 'v:alpha', value: '先写的', by: 'session-a' })
// 一条「已经过期」的命名槽：过期不是删除，页面上要能看出它曾经写过。
writeRegister({
  slot: 'v:旧口径',
  value: '早该失效了',
  by: 'session-a',
  exp: new Date(Date.now() - 60_000).toISOString(),
})

{
  const state = collectPanelState()
  const focus = state.registers.slots.find(s => s.key === '焦点')
  check('焦点取最新一条', focus.empty === false && focus.value.task === '后来这条该赢')
  check('焦点没过期', focus.expired === false)
  check('写的会话记下来了', focus.by === 'session-b')
  check('坑是数组形状', Array.isArray(state.registers.slots.find(s => s.key === '坑').value))
  // 排序规则不钉死（`localeCompare` 在中文上是按拼音还是按码点，随平台 locale 变），
  // 钉的是「三个都在、顺序两次调用一致」—— 页面每秒重画一次，顺序一抖就看见它在跳。
  const namedKeys = state.registers.named.map(r => r.key)
  check('命名槽三个都在', namedKeys.length === 3
    && ['v:alpha', 'v:面板口径', 'v:旧口径'].every(key => namedKeys.includes(key)))
  check('命名槽顺序稳定', collectPanelState().registers.named.map(r => r.key).join(',') === namedKeys.join(','))
  const old = state.registers.named.find(r => r.key === 'v:旧口径')
  check('过期命名槽仍然出现且标 expired', old !== undefined && old.expired === true)
  check('活跃命名槽计数不含过期那条', state.registers.namedActive === 2)
  check('过期槽名进了 expiredKeys', state.registers.expiredKeys.includes('v:旧口径'))
}

// ---------------------------------------------------------------- 队列
addQueueEntry({ from: 'session-a', kind: 'task', title: '等着认领的一条' })
addQueueEntry({ from: 'session-a', kind: 'finding', title: '第二条' })
{
  // 手写一条 taken，`takenAt` 放到三小时前 —— 认领超时的判定只能靠它，
  // 文件 mtime 和 ts 都不算数（rename 不改 mtime）。默认阈值 120 分钟。
  const takenDir = join(dataDir, 'queue', 'taken')
  mkdirSync(takenDir, { recursive: true })
  const path = join(takenDir, 'manual-1.json')
  writeFileSync(path, JSON.stringify({
    id: 'manual-1',
    from: 'session-b',
    kind: 'handoff',
    title: '认领了但一直没动',
    ts: new Date(Date.now() - 3 * 3600_000).toISOString(),
    takenAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  }), 'utf8')
}
{
  const state = collectPanelState()
  check('pending 两条', state.queue.counts.pending === 2)
  check('taken 一条', state.queue.counts.taken === 1)
  check('认领超时被标出来', state.queue.counts.overdue === 1)
  check('超时那条带 overdue 标记', state.queue.taken[0].overdue === true)
  check('没超时的条目不带标记', state.queue.pending.every(e => e.overdue === false))
  check('阈值口径来自配置', state.queue.takenStaleMinutes === 120)
}

// ---------------------------------------------------------------- 小栈
{
  pushStack('stack-session-a', ['第一脚', '第二脚', '第三脚'])
  const state = collectPanelState()
  const stack = state.stacks.find(s => s.sessionId === 'stack-session-a')
  check('小栈被列出来', stack !== undefined)
  check('深度等于帧数', stack.depth === 3)
  check('顶帧在前（depth 降序）', stack.frames.map(f => f.depth).join(',') === '3,2,1')
  check('顶帧内容对得上', stack.frames[0].what === '第三脚')
  check('还没弹过', stack.popped === 0)
}

{
  popStack('stack-session-a', '想完了')
  const state = collectPanelState()
  const stack = state.stacks.find(s => s.sessionId === 'stack-session-a')
  check('弹一帧后深度 2', stack.depth === 2)
  check('弹掉的那帧计数进去', stack.popped === 1)
}

{
  // 全部弹空之后目录还在，但不该再占一行 —— 否则页面会被几十个「0 层」塞满。
  popStack('stack-session-a')
  popStack('stack-session-a')
  const state = collectPanelState()
  check('弹空的小栈不再列出', state.stacks.every(s => s.sessionId !== 'stack-session-a'))
}

{
  // 「最近完成」按完成时刻算，不按投递时刻。这里造 21 条：投得最晚的那条反而是最早做完的，
  // 按 ts 截会把「刚刚做完的老活」挤掉 —— 而那正是页面上最该看见的那条。
  const doneDir = join(dataDir, 'queue', 'done')
  mkdirSync(doneDir, { recursive: true })
  for (let i = 0; i < 21; i += 1) {
    const minutes = String(i).padStart(2, '0')
    const doneMinutes = String(20 - i).padStart(2, '0')
    writeFileSync(join(doneDir, `d${i}.json`), JSON.stringify({
      id: `d${i}`,
      from: 'session-a',
      kind: 'task',
      title: `第 ${i} 条`,
      ts: `2026-11-19T01:${minutes}:00+08:00`,
      doneAt: `2026-11-19T05:${doneMinutes}:00+08:00`,
    }), 'utf8')
  }
  const state = collectPanelState()
  check('done 只留 20 条', state.queue.done.length === 20)
  check('最近完成的是 doneAt 最新的那条', state.queue.done[0].id === 'd0')
  check('被截掉的是 doneAt 最旧的那条', state.queue.done.every(entry => entry.id !== 'd20'))
  check('完成总数照实报', state.queue.counts.done === 21)
}

{
  // 坏帧不能让整条栈「看起来是空的」：`readStack` 要报 broken，页面才能说「读不出 n」。
  const brokenDir = join(dataDir, 'stack', 'small', 'broken-session')
  mkdirSync(brokenDir, { recursive: true })
  writeFileSync(join(brokenDir, 'broken.json'), '{', 'utf8')
  const state = collectPanelState()
  const stack = state.stacks.find(s => s.sessionId === 'broken-session')
  check('只有坏帧的会话仍然列出来', stack !== undefined)
  check('坏帧的栈深度是 0', stack !== undefined && stack.depth === 0)
  check('坏帧被计数（不是静默消失）', stack !== undefined && stack.broken === 1)
}

// ---------------------------------------------------------------- 路由注册
/** 假响应：只收 writeHead 与 end 的入参。 */
function fakeRes() {
  return {
    status: null,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(chunk) { this.body += chunk ?? '' },
  }
}

/**
 * 假 Web 服务器 + 假上下文。
 *
 * 只实现 panel.mjs 用到的三处：`ctx.inject`、`webCtx.effect`、`webCtx.webServer.register`。
 * `routes` 归这个假服务器所有、跨多次挂载共享 —— 真 WebServer 的路由表也是它自己的，
 * 子插件卸载只撤它自己那两条。这样才测得出「卸载后重挂不撞 duplicate」。
 */
function fakeWeb() {
  const routes = new Map()
  return {
    routes,
    /** 一次「挂一个子插件」：返回的 `dispose` 模拟 Cordis 卸载那一层。 */
    attach() {
      const effects = []
      const webCtx = {
        webServer: {
          register(route) {
            // 真 WebServer 对同 kind、同路径重复注册是抛错的，假的那份照抄，好让「没撤干净」暴露。
            if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`)
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
        },
        // 真 cordis 里 effect 把「execute 的返回值」当清理函数收集起来，卸载时逆序调。
        effect(execute) { effects.push(execute()) },
        on() {},
      }
      return {
        ctx: { inject(deps, callback) { if (deps.includes('webServer')) callback(webCtx) } },
        dispose() { for (const off of effects.splice(0).reverse()) off() },
      }
    },
  }
}

{
  const fake = fakeWeb()
  const child = fake.attach()
  const handle = registerPanel(child.ctx)
  check('挂上了（mounted）', handle.mounted === true)
  check('两条路由都在', fake.routes.has('/songline') && fake.routes.has('/songline/state'))
  // 页面走 prefix（尾斜杠也能开），数据走 exact（不然 `/songline/state` 会被页面那条吃掉）。
  check('页面是 prefix、数据是 exact',
    fake.routes.get('/songline').kind === 'prefix' && fake.routes.get('/songline/state').kind === 'exact')

  const page = fakeRes()
  fake.routes.get('/songline').handler({}, page)
  check('页面回 200', page.status === 200)
  check('页面是 utf-8 HTML', page.headers['Content-Type'].startsWith('text/html'))
  check('页面里带轮询脚本', page.body.includes("BASE + '/state'"))

  const json = fakeRes()
  fake.routes.get('/songline/state').handler({}, json)
  check('状态回 200', json.status === 200)
  check('状态是 JSON', json.headers['Content-Type'].startsWith('application/json'))
  check('状态不缓存', String(json.headers['Cache-Control']).includes('no-store'))
  let parsed
  try { parsed = JSON.parse(json.body) } catch (error) { problems.push(`状态不是合法 JSON：${error.message}`) }
  check('JSON 里有五槽', parsed !== undefined && parsed.registers.slots.length === 5)
  // 面板每秒轮询、只在内容变了才重画。凡是每秒都变的字段塞进响应，就等于逼页面每秒重画，
  // 展开的详情每次被收回去 —— 所以队列条目里不该有 `ageMs`（codex 2026-11-30 复现过）。
  check('队列条目不返回秒变的 ageMs',
    ['pending', 'taken', 'done'].every(lane => (parsed?.queue?.[lane] ?? []).every(entry => !('ageMs' in entry))))

  child.dispose()
  check('卸载后路由撤干净', fake.routes.size === 0)
  check('卸载后 mounted 复位为 false', handle.mounted === false)

  // 热加载就是「卸旧挂新」。同一个路由表上再挂一次，不该撞 duplicate —— 撞了就说明上一次没撤干净。
  const again = fake.attach()
  const second = registerPanel(again.ctx)
  check('卸载后能重挂', second.mounted === true && fake.routes.size === 2)
  again.dispose()
}

{
  // 别人先占了 `/songline/state`：第二条注册会抛。抛之前必须把第一条撤掉，
  // 否则 `/songline` 会被一个半挂着的面板永久占住，而报错早就过去了。
  const fake = fakeWeb()
  fake.routes.set('/songline/state', { kind: 'exact', path: '/songline/state', handler() {} })
  const child = fake.attach()
  let threw = false
  try { registerPanel(child.ctx) } catch { threw = true }
  check('路由冲突时抛出来', threw === true)
  check('冲突时不残留页面路由', fake.routes.has('/songline') === false)
  check('冲突时别人占的那条还在', fake.routes.has('/songline/state') === true)
}

{
  // 没有 webServer 服务的组合（headless profile）不能抛，也不能假装挂上。
  const handle = registerPanel({ inject(deps, callback) { /* 服务永不到场：什么都不做 */ } })
  check('没有 webServer 时不报错', true)
  check('没有 webServer 时 mounted 为 false', handle.mounted === false)
}

// ---------------------------------------------------------------- 收尾
rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ 面板验收失败 ${problems.length} 条：`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log('✓ 面板验收通过：五槽顺序、过期保留、命名槽计数、队列超时、小栈顶帧、路由注册与撤回')
