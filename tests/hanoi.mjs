// 汉诺塔验收：拿标准递归解当对照，验小栈的压/弹序列与 popped/ 落盘。
//
//   node tests/hanoi.mjs        # N=5，31 步
//   node tests/hanoi.mjs 4      # N=4，15 步
//
// 为什么用汉诺塔：每一步唯一确定、答案可算，栈实现只要有一处错位
// （LIFO 顺序、漏帧、depth 分配、落盘乱序），回读序列就跟理论解对不上。
// 拿已知答案验工具，不是再编一套测试样例。
//
// 数据写在临时目录里，跑完删掉，不碰任何真实数据。

import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStore, pushStack, popStack, readStack } from '../store.mjs'

const N = Number(process.argv[2] ?? 5)
if (!Number.isInteger(N) || N < 1 || N > 12) {
  console.error('N 要是 1..12 的整数')
  process.exit(1)
}

const dataDir = mkdtempSync(join(tmpdir(), 'songline-hanoi-'))
configureStore({ dataDir })
const sessionId = `hanoi-${N}-${Date.now()}`

/** 理论解：标准递归，只记落盘那一步。 */
function theory(n, from, to, via, out) {
  if (n === 0) return
  theory(n - 1, from, via, to, out)
  out.push(from + to)
  theory(n - 1, via, to, from, out)
}
const expected = []
theory(N, 'A', 'C', 'B', expected)

/** 展开一帧为三条：倒序压，让「先做的」落在顶。 */
const expand = (n, from, to, via) => [
  `hanoi(${n - 1}, ${via}->${to}, via ${from})`,
  `move(${n}, ${from}->${to})`,
  `hanoi(${n - 1}, ${from}->${via}, via ${to})`,
]

const problems = []
pushStack(sessionId, [`hanoi(${N}, A->C, via B)`])

let guard = 0
while (guard++ < 10000) {
  const { frames } = readStack(sessionId)
  if (frames.length === 0) break
  const top = popStack(sessionId, 'hanoi 验收')
  if (top === undefined) break
  const m = /^(hanoi|move)\((\d+),\s*([A-C])->([A-C])/.exec(top.what)
  if (m === null) { problems.push(`认不出的帧：${top.what}`); break }
  const n = Number(m[2])
  if (m[1] === 'move' || n === 1) continue
  const via = (/via ([A-C])/.exec(top.what) ?? [])[1]
  const pushed = pushStack(sessionId, expand(n, m[3], m[4], via))
  // 压三条只回来两条，就说明有帧被去重逻辑静默吞了 —— 那会让整棵树少一截。
  if (pushed.length !== 3) problems.push(`${top.what} 展开后只压进 ${pushed.length} 帧`)
}

// 回读 popped/：按 poppedAt 排，不是 ts —— ts 是压入时刻，同批压三条会撞在同一毫秒。
const poppedDir = join(dataDir, 'stack', 'small', sessionId, 'popped')
const records = readdirSync(poppedDir)
  .map(name => JSON.parse(readFileSync(join(poppedDir, name), 'utf8')))
  .sort((a, b) => (a.poppedAt < b.poppedAt ? -1 : 1))

const landed = []
for (const record of records) {
  const m = /^(hanoi|move)\((\d+),\s*([A-C])->([A-C])/.exec(record.what)
  if (m === null) continue
  if (m[1] === 'move' || Number(m[2]) === 1) landed.push(m[3] + m[4])
}

if (landed.length !== expected.length) {
  problems.push(`落盘 ${landed.length} 步，理论 ${expected.length} 步`)
} else {
  const at = landed.findIndex((step, i) => step !== expected[i])
  if (at >= 0) problems.push(`第 ${at + 1} 步不一致：拿到 ${landed[at]}，理论 ${expected[at]}`)
}

const peak = records.length === 0 ? 0 : Math.max(...records.map(r => r.depth ?? 0))
if (peak !== 2 * N - 1) problems.push(`峰值栈深 ${peak}，理论 ${2 * N - 1}`)

// 落盘序号必须一一对应：同一次压帧里的三条 poppedAt 唯一，拼起来才不串。
const uniquePoppedAt = new Set(records.map(r => r.poppedAt)).size
if (uniquePoppedAt !== records.length) problems.push(`poppedAt 有重复（${uniquePoppedAt}/${records.length}），回读顺序不可靠`)

rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ N=${N} 汉诺塔验收失败：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}

console.log(`✓ N=${N} 汉诺塔验收通过：${expected.length} 步、${records.length} 帧、峰值 ${peak} 层，序列与理论解逐项一致`)
