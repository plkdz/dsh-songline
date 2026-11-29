// 空小栈的分档与清理验收：标记线 / 删除线 / 不该动的那几种。
//
//   node tests/stack-prune.mjs
//
// 这个功能会**真删目录**，所以用例的重点不是「能不能删」，而是「哪些绝不能删」：
// 还有未弹帧的、读盘不干净的、没到期的。写错一条就是删掉别人的活。

import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { configureStore, pruneStacks, scanPrunableStacks } from '../store.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-prune-'))
const stackRoot = join(dataDir, 'stack', 'small')

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }

/**
 * 建一个会话目录，可以带帧、带归档帧、或带一个陌生文件。
 * @param sessionId - 目录名。
 * @param options - `{ frames, popped, ageDays, foreign, badPopped }`。
 */
function makeStack(sessionId, { frames = 0, popped = 0, ageDays = 0, foreign = null, badPopped = false } = {}) {
  const dir = join(stackRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  const stamp = new Date(Date.now() - ageDays * 86400000)
  const age = path => utimesSync(path, stamp, stamp)

  for (let i = 0; i < frames; i += 1) {
    const path = join(dir, `frame-${i}.json`)
    writeFileSync(path, JSON.stringify({ id: `frame-${i}`, what: `第 ${i} 脚`, depth: i + 1 }), 'utf8')
    age(path)
  }
  if (popped > 0 || badPopped) {
    mkdirSync(join(dir, 'popped'), { recursive: true })
    for (let i = 0; i < popped; i += 1) {
      const path = join(dir, 'popped', `popped-${i}.json`)
      writeFileSync(path, JSON.stringify({ id: `popped-${i}`, what: `弹掉的 ${i}` }), 'utf8')
      age(path)
    }
    if (badPopped) writeFileSync(join(dir, 'popped', 'notes.txt'), 'not a frame', 'utf8')
  }
  if (foreign !== null) writeFileSync(join(dir, foreign), 'x', 'utf8')
  return dir
}

configureStore({ dataDir, stackTtlDays: 7, stackMarkDays: 1 })

// ---------------------------------------------------------------- 造现场
makeStack('empty-session')
makeStack('fresh-session', { popped: 3, ageDays: 0.1 })
makeStack('marked-session', { popped: 5, ageDays: 2 })
makeStack('expired-session', { popped: 4, ageDays: 8 })
makeStack('ancient-empty-session', { ageDays: 30 })          // 空目录：判断不了时间就别动
makeStack('frame-session', { frames: 2, ageDays: 30 })        // 有未弹帧：放多久都不删
makeStack('foreign-session', { popped: 1, ageDays: 30, foreign: 'notes.md', badPopped: false })
makeStack('bad-popped-session', { popped: 1, ageDays: 30, badPopped: true })

// ---------------------------------------------------------------- 分档
{
  const scan = scanPrunableStacks()
  const byVerdict = verdict => scan[verdict].map(item => item.sessionId).sort().join(',')

  check('标记线是按天算出来的', scan.markDays === 1)
  check('删除线是按天算出来的', scan.ttlDays === 7)
  check('只有过了 7 天的那一个进 expired', byVerdict('expired') === 'expired-session')
  check('过了 1 天没到 7 天的进 marked', byVerdict('marked') === 'marked-session')
  check('有未弹帧的留在 kept（哪怕 30 天前）',
    scan.kept.some(item => item.sessionId === 'frame-session'))
  check('没到标记线的留在 kept', scan.kept.some(item => item.sessionId === 'fresh-session'))
  check('空目录留在 kept（判断不了时间）',
    scan.kept.some(item => item.sessionId === 'ancient-empty-session' && item.verdict === 'empty'))
  check('有陌生文件的一律 skip', byVerdict('skipped').includes('foreign-session'))
  check('popped 里有非帧文件的一律 skip', byVerdict('skipped').includes('bad-popped-session'))
  check('expired 里绝不会有带帧的',
    scan.expired.every(item => item.sessionId !== 'frame-session'))
}

// ---------------------------------------------------------------- 真删
{
  const result = pruneStacks()
  check('只删了 expired 那一个', result.removed.length === 1 && result.removed[0].sessionId === 'expired-session')
  check('删掉的目录确实不在了', existsSync(join(stackRoot, 'expired-session')) === false)
  check('过标记线的还在（没到删除线）', existsSync(join(stackRoot, 'marked-session')) === true)
  check('带未弹帧的还在', existsSync(join(stackRoot, 'frame-session')) === true)
  check('有陌生文件的还在', existsSync(join(stackRoot, 'foreign-session')) === true)
  check('空目录还在', existsSync(join(stackRoot, 'ancient-empty-session')) === true)
  check('skip 的会报出来', result.skipped.length >= 2)
}

// ---------------------------------------------------------------- 再跑一次：没有可删的
{
  const again = pruneStacks()
  check('第二次没有可删的（幂等）', again.removed.length === 0)
  check('第二次也不多删', existsSync(join(stackRoot, 'marked-session')) === true)
}

// ---------------------------------------------------------------- 配置可覆盖
{
  configureStore({ dataDir, stackTtlDays: 2, stackMarkDays: 0.5 })
  const scan = scanPrunableStacks()
  check('删除线可以调短：2 天前的那个进 expired',
    scan.expired.some(item => item.sessionId === 'marked-session'))
  check('标记线也跟着调了', scan.markDays === 1)
  configureStore({ dataDir, stackTtlDays: 7, stackMarkDays: 1 })
}

rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ 小栈清理验收失败 ${problems.length} 条：`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

console.log('✓ 小栈清理验收通过：标记线/删除线分档、带帧不删、读盘不干净不删、真删只删到期的、幂等')
