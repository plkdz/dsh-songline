// 队列六态验收：投、认领、完成、退回，加上坏文件与路径穿越。
//
//   node tests/queue.mjs
//
// 队列这几条边全是「错了不会响」的类型：认领走 rename 的 ENOENT 当 CAS，
// 少了就是两个会话干同一件事；ageOf 不认 takenAt，「认领超 2 小时」的提醒永远不触发；
// id 带 `..` 能删掉一条真数据。这些都得拿用例钉住。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addQueueEntry,
  completeQueueEntry,
  configureStore,
  readQueueState,
  releaseQueueEntry,
  takeQueueEntry,
} from '../store.mjs'

import { tools } from '../tools.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-queue-'))
configureStore({ dataDir })

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }

// ---------------------------------------------------------------- 投
addQueueEntry({ from: 'a', kind: 'task', title: '第一条' })
addQueueEntry({ from: 'b', kind: 'handoff', title: '第二条', detail: '细节' })
addQueueEntry({ from: 'c', kind: 'finding', title: '第三条' })

const pending = readQueueState('pending')
check('投三条后 pending 有三条', pending.entries.length === 3)
check('pending 按时间升序，最老的在前', pending.entries[0].title === '第一条')
check('detail 存下来了', pending.entries[1].detail === '细节')
check('kind 存下来了', pending.entries[0].kind === 'task')

// ---------------------------------------------------------------- 认领
const first = pending.entries[0]
const claimed = takeQueueEntry()
check('不带 id 认领最老一条', claimed !== undefined && claimed.id === first.id)
check('认领后 pending 剩两条', readQueueState('pending').entries.length === 2)

const taken = readQueueState('taken')
check('taken 里有一条', taken.entries.length === 1)
check('认领写上了 takenAt', typeof taken.entries[0].takenAt === 'string')
// rename 不改 mtime、ts 也是认领前写的，所以 ageOf 必须优先 takenAt ——
// 否则「认领多久了」恒等于 0，「超 2 小时」的提醒永远不触发。
check('ageOf 用的是 takenAt（刚认领应接近 0）', taken.entries[0].ageMs < 60_000)

check('重复认领同一条返回 undefined（被抢）', takeQueueEntry(first.id) === undefined)

// ---------------------------------------------------------------- 完成
const finished = completeQueueEntry(first.id, '做完了')
check('完成返回带 note 和 doneAt 的条目',
  finished !== undefined && finished.note === '做完了' && typeof finished.doneAt === 'string')
check('done 里有一条', readQueueState('done').entries.length === 1)
check('完成后 taken 清空', readQueueState('taken').entries.length === 0)

// ---------------------------------------------------------------- 退回
const second = readQueueState('pending').entries[0]
takeQueueEntry(second.id)
check('认领后 taken 有一条', readQueueState('taken').entries.length === 1)
releaseQueueEntry(second.id)
check('退回后 taken 空', readQueueState('taken').entries.length === 0)
check('退回后 pending 恢复两条', readQueueState('pending').entries.length === 2)

// ---------------------------------------------------------------- 不存在的 id
check('take 不存在的 id 返回 undefined', takeQueueEntry('nope-0000') === undefined)
check('complete 不存在的 id 返回 undefined', completeQueueEntry('nope-0001') === undefined)

// ---------------------------------------------------------------- 坏文件
writeFileSync(join(dataDir, 'queue', 'pending', 'broken-one.json'), '{ 这不是 json', 'utf8')
const withBroken = readQueueState('pending')
check('解析不了的条目记进 broken', withBroken.broken === 1)
check('坏文件不影响好条目', withBroken.entries.length === 2)

// ---------------------------------------------------------------- id 安全
let rejected = 0
for (const id of ['../escape', 'a/b', 'a\\b', '.', '..', '']) {
  try { takeQueueEntry(id) } catch { rejected += 1 }
}
check('含路径字符或空串的 id 一律拒绝', rejected === 6)

// ---------------------------------------------------------------- reg_get 的队列视图
// 此时：pending 两条（其中一条是坏的）、taken 空、done 一条。
const get = tools.find(t => t.name === 'reg_get')
const view = await get.execute({ slot: '队列' }, { agent: { session: { id: 'queue-view' } } })
const text = get.output.render({ slot: '队列' }, view)[0].text
check('reg_get 队列视图报出 pending 条数', text.includes('pending 2 条'))
check('reg_get 队列视图报出坏条目（不能静默少一条）', text.includes('另有 1 条读不出来'))
check('reg_get 队列视图的明细只含 pending + taken', text.includes('明细 2 条'))

rmSync(dataDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ 队列验收失败 ${problems.length} 项：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log('✓ 队列验收通过：投/认领/完成/退回、takenAt、坏文件计数、id 路径穿越')
