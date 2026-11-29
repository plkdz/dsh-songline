// 小栈的分档与清理验收：标记线 / 删除线 / 不该动的那几种。
//
//   node tests/stack-prune.mjs
//
// 这个功能会**真删目录**，包括还压着帧的那种（2026-11-30 定的口径：1 天标记、7 天照删）。
// 所以用例的重点是「哪些绝不能删」：读盘不干净的、还没到期的。写错一条就是删掉别人的活。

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
makeStack('ancient-empty-session', { ageDays: 30 })           // 空目录：判断不了时间就别动
makeStack('frame-session', { frames: 2, ageDays: 30 })        // 带帧也照样过期：30 天前 → expired
makeStack('frame-marked-session', { frames: 1, ageDays: 2 })  // 带帧、过标记线没到删除线 → marked
makeStack('frame-fresh-session', { frames: 3, ageDays: 0.2 }) // 带帧、还没到标记线 → kept
makeStack('foreign-session', { popped: 1, ageDays: 30, foreign: 'notes.md', badPopped: false })
makeStack('bad-popped-session', { popped: 1, ageDays: 30, badPopped: true })

// ---------------------------------------------------------------- 分档
{
  const scan = scanPrunableStacks()
  const byVerdict = verdict => scan[verdict].map(item => item.sessionId).sort().join(',')

  check('标记线是按天算出来的', scan.markDays === 1)
  check('删除线是按天算出来的', scan.ttlDays === 7)
  check('过了 7 天的进 expired：空壳和带 2 帧的都在里面',
    byVerdict('expired') === 'expired-session,frame-session')
  check('过 1 天没到 7 天的进 marked：空壳和带 1 帧的都在里面',
    byVerdict('marked') === 'frame-marked-session,marked-session')
  check('带帧但没到标记线的留在 kept',
    scan.kept.some(item => item.sessionId === 'frame-fresh-session' && item.frames === 3))
  check('没到标记线的留在 kept', scan.kept.some(item => item.sessionId === 'fresh-session'))
  check('空目录留在 kept（判断不了时间）',
    scan.kept.some(item => item.sessionId === 'ancient-empty-session' && item.verdict === 'empty'))
  check('有陌生文件的一律 skip', byVerdict('skipped').includes('foreign-session'))
  check('popped 里有非帧文件的一律 skip', byVerdict('skipped').includes('bad-popped-session'))
  check('带帧的条目把帧数报出来',
    scan.expired.find(item => item.sessionId === 'frame-session')?.frames === 2)
}

// ---------------------------------------------------------------- 真删
{
  const result = pruneStacks()
  const removedIds = result.removed.map(item => item.sessionId).sort().join(',')
  check('只删了 expired 那两个（空壳 + 带帧的）',
    result.removed.length === 2 && removedIds === 'expired-session,frame-session')
  check('删掉的目录确实不在了', existsSync(join(stackRoot, 'expired-session')) === false)
  check('带未弹帧的那个也真没了', existsSync(join(stackRoot, 'frame-session')) === false)
  check('删掉的条目记着丢了 2 帧',
    result.removed.find(item => item.sessionId === 'frame-session')?.frames === 2)
  check('过标记线的还在（没到删除线）', existsSync(join(stackRoot, 'marked-session')) === true)
  check('带帧、过标记线的也还在', existsSync(join(stackRoot, 'frame-marked-session')) === true)
  check('带帧、没到期的还在', existsSync(join(stackRoot, 'frame-fresh-session')) === true)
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

console.log('✓ 小栈清理验收通过：标记线/删除线分档、带未弹帧的照样到期并连帧删掉、读盘不干净不删、幂等')
