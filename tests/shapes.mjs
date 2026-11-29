// 槽值形状验收：写得不对时，三处都得说出来 —— 简报、写入提示、reg_check。
//
//   node tests/shapes.mjs
//
// 背景：这些槽的字段名是契约（现场认 task/stop/resume、坑认 what/fix……）。
// 早期版本遇到认不出的形状会静默显示「未记」或「坑是空的」，写入方以为成功了、
// 读到的人以为当时没写 —— 两头都不知道出了问题。这个用例表就是钉住那段行为的。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStore, localIso } from '../store.mjs'
import { configureBrief, renderBrief } from '../brief.mjs'
import { tools } from '../tools.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-shapes-'))
configureStore({ dataDir })
// 不设 workspaceRoot：这一组只验槽的渲染，不牵扯 memory/ 和 todos/ 的读取。
configureBrief({ workspaceRoot: '' })

const problems = []
const check = (label, ok) => {
  if (!ok) problems.push(label)
}

const now = new Date()
const rec = value => ({
  ts: localIso(now),
  by: 'tester',
  value,
  exp: localIso(new Date(now.getTime() + 3600_000)),
})

/** 渲染一遍，返回匹配某个槽的那一行。 */
function line(slots, pattern, extra = {}) {
  const registers = { slots, named: {}, expired: new Set(), broken: 0, ...extra }
  const text = renderBrief({ sessionId: 'tester', registers, now })
  return text.split('\n').find(l => pattern.test(l)) ?? ''
}

// ---------------------------------------------------------------- 一、渲染兜底

check('坑写成中文键时，不该说「坑是空的」',
  !line({ 坑: rec({ 小栈展开: 'x' }) }, /^警示：/).includes('坑是空的'))
check('坑写成中文键时，要写「形状认不出」并给出实际键',
  /形状认不出/.test(line({ 坑: rec({ 小栈展开: 'x' }) }, /^警示：/))
  && /实际键：小栈展开/.test(line({ 坑: rec({ 小栈展开: 'x' }) }, /^警示：/)))

check('现场写成中文键时，要写「形状认不出」',
  /形状认不出/.test(line({ 现场: rec({ 事: 'x' }) }, /^现场：/)))

check('焦点写成中文键时，不该显示成「（焦点是空的）」',
  !line({ 焦点: rec({ 事: 'x' }) }, /^焦点：/).includes('（焦点是空的）'))
check('焦点写成中文键时，要写「形状认不出」',
  /形状认不出/.test(line({ 焦点: rec({ 事: 'x' }) }, /^焦点：/)))

check('规矩写成中文键时，要写「形状认不出」',
  /形状认不出/.test(line({ 规矩: rec({ 规矩: 'x' }) }, /^规矩：/)))

check('卡住写成中文键时，要写「形状认不出」',
  /形状认不出/.test(line({ 卡住: rec({ 原因: 'x' }) }, /^卡住：/)))

check('field 遇到空数组时不该在句子里留洞',
  !/停因\s{2}/.test(line({ 现场: rec({ task: 'x', stop: [], resume: '' }) }, /^现场：/)))

check('坑被清空（null）时说「没有坑」，不是「形状认不出」',
  line({ 坑: rec(null) }, /^警示：/).includes('坑是空的'))

check('形状正常的坑照常显示内容',
  line({ 坑: rec([{ what: '先弹后压', fix: '否则留壳' }]) }, /^警示：/).includes('先弹后压'))

check('有读不出来的记录时，警示段要说出来',
  /另有 2 条记录读不出来/.test(
    line({ 坑: rec(null) }, /^警示：/, { broken: 2 })))

// ---------------------------------------------------------------- 二、写入提示

const exec = { agent: { session: { id: 'shape-test' } } }
const tool = name => tools.find(t => t.name === name)
const set = tool('reg_set')
const get = tool('reg_get')
const checkTool = tool('reg_check')

const badWrite = await set.execute({ slot: '坑', value: { 小栈展开: 'x' } }, exec)
check('写入形状错的坑时，要给出提示', typeof badWrite.note === 'string' && badWrite.note.includes('认不出'))
// note 曾自带一个「。」前缀，和句尾那个拼成「过期。。简报认不出」——
// 只在 note 非空时出现，所以形状提示上线之后才露出来。
check('写入提示不该拼出连续两个句号',
  !set.output.render({ slot: '坑' }, badWrite)[0].text.includes('。。'))

// 写入之后、改对之前，最新一条就是坏的 —— 这时候 reg_check 必须看得见它。
// （顺序很重要：先写成好的再查，就等于自己把证据擦掉了。）
const brokenState = await checkTool.execute({}, exec)
check('值形状不合约时，reg_check 要报出来',
  brokenState.ok === false && brokenState.problems.some(p => p.includes('形状认不出')))

const goodWrite = await set.execute({ slot: '坑', value: [{ what: 'a', fix: 'b' }] }, exec)
check('写入形状正确的坑时，不该有提示', goodWrite.note === undefined)

// ---------------------------------------------------------------- 三、reg_check 闭环

await set.execute({ slot: '现场', value: { task: 'a', stop: 'b', resume: 'c' } }, exec)
const cleanState = await checkTool.execute({}, exec)
check('改成正确形状后，reg_check 要转绿',
  cleanState.ok === true && cleanState.problems.length === 0)

// ---------------------------------------------------------------- 四、reg_get 截断

const long = '很长的内容'.repeat(40)
await set.execute({ slot: '规矩', value: long }, exec)
const shortView = get.output.render({ slot: '规矩' }, await get.execute({ slot: '规矩' }, exec))[0].text
check('reg_get 读长文且没给 detail 时，要说明已截断', shortView.includes('已截断'))
const fullView = get.output.render({ slot: '规矩', detail: true }, await get.execute({ slot: '规矩', detail: true }, exec))[0].text
check('给了 detail 时，不该再提示截断', !fullView.includes('已截断'))

rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ 槽值形状验收失败 ${problems.length} 项：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log('✓ 槽值形状验收通过：渲染兜底、写入提示、reg_check 闭环、reg_get 截断')
