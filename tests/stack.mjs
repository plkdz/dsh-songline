// 小栈的压弹语义：**同名帧必须照压**。
//
// 2026-11-29 实测：按内容去重会在「压三条」时静默吞掉一条，栈少一截而调用方以为压满了。
// 6 层汉诺塔第三轮子代理就是这么崩的 —— 它的第三批留下了 `H1 A>C B`，
// 第四批又要压同一条，被当成「绕了」跳过，栈只到 6 层而它以为 7 层。
//
// 数据写在临时目录，跑完删掉，不碰真实数据。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStore, pushStack, popStack, readStack } from '../store.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-stack-'))
configureStore({ dataDir })

const problems = []
const check = (name, ok, detail = '') => {
  if (!ok) problems.push(`${name}${detail === '' ? '' : `：${detail}`}`)
}

// 1) 同一批里出现两条一样的，三条都要进 —— 那是栈上两个真实的位置
const sid1 = `same-batch-${Date.now()}`
const batch = pushStack(sid1, ['H1 A>C B', 'M1 A>C', 'H1 A>C B'])
check('同批同名照压', batch.length === 3, `实际进了 ${batch.length} 条`)
check('同批之后栈深 3', readStack(sid1).frames.length === 3, `实际 ${readStack(sid1).frames.length} 层`)

// 2) 跨调用同名照压
const more = pushStack(sid1, ['H1 A>C B'])
check('跨调用同名照压', more.length === 1, `实际进了 ${more.length} 条`)
check('跨调用之后栈深 4', readStack(sid1).frames.length === 4, `实际 ${readStack(sid1).frames.length} 层`)

// 3) 复现第三轮子代理的真实压栈序列：批 4 必须压进 3 条、栈深 7
//    （修复前这里是 6 层 —— 少的正是被同名去重吞掉的那一条）
const sid2 = `repro-${Date.now()}`
pushStack(sid2, ['H6 A>C B'])
popStack(sid2)
pushStack(sid2, ['H5 B>C A', 'H1 A>C B', 'H5 A>B C'])
popStack(sid2)
pushStack(sid2, ['H4 C>B A', 'H1 A>B C', 'H4 A>C B'])
popStack(sid2)
const batch4 = pushStack(sid2, ['H3 C>B A', 'H1 A>C B', 'H3 A>B C'])
check('复现序列：批 4 压进 3 条', batch4.length === 3, `实际进了 ${batch4.length} 条`)
check('复现序列：栈深 7', readStack(sid2).frames.length === 7, `实际 ${readStack(sid2).frames.length} 层`)

rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error('✗ 小栈压弹语义验收失败：')
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log(`✓ 小栈压弹语义验收通过：同名照压（同批 ${batch.length} 条 / 跨调用 ${more.length} 条）、复现序列批 4 全进`)
