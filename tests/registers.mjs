// 寄存器读写验收：过期、清除、隐藏、多写者、坏记录。
//
//   node tests/registers.mjs
//
// 这几条规则平时看不出来，坏了却直接改变「简报说了什么」：
// 「过期不隐藏」和「坑过期整条消失」是两条**相反**的规则，写反了不会报错，
// 只是某天开始某一段悄悄不见。

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { configureStore, readRegisters, writeRegister } from '../store.mjs'

const dataDir = mkdtempSync(join(tmpdir(), 'songline-registers-'))
configureStore({ dataDir })

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }

const PAST = '2020-01-01T00:00:00+08:00'

// ---------------------------------------------------------------- 写与读
writeRegister({ slot: '焦点', value: { task: '正在做的事' }, by: 'session-a' })
check('写完能读到', readRegisters().slots['焦点']?.value.task === '正在做的事')

// ---------------------------------------------------------------- 清除
writeRegister({ slot: '焦点', value: null, by: 'session-a' })
const afterClear = readRegisters()
check('清除后不在 slots 里', afterClear.slots['焦点'] === undefined)
check('清除后进 expired', afterClear.expired.has('焦点'))

// ---------------------------------------------------------------- 过期：不隐藏
writeRegister({ slot: '现场', value: { task: '旧的现场' }, by: 'session-a', exp: PAST })
const afterExpire = readRegisters()
check('过期的现场仍留在 slots（过期不隐藏）', afterExpire.slots['现场'] !== undefined)
check('过期的现场同时进 expired', afterExpire.expired.has('现场'))

// ---------------------------------------------------------------- 过期：坑整条消失
writeRegister({ slot: '坑', value: [{ what: '很久以前的坑', fix: '修法' }], by: 'session-a', exp: PAST })
const afterWarnExpire = readRegisters()
check('坑过期后整条不显示', afterWarnExpire.slots['坑'] === undefined)
check('坑过期仍记进 expired（统计得到）', afterWarnExpire.expired.has('坑'))

// 没过期的坑照常显示 —— 别把「过期消失」写成「坑永远不显示」。
writeRegister({ slot: '坑', value: [{ what: '新的坑', fix: '修法' }], by: 'session-a' })
check('没过期的坑正常显示', readRegisters().slots['坑'] !== undefined)

// ---------------------------------------------------------------- 命名槽
writeRegister({ slot: 'v:note', value: '放在命名槽里的东西', by: 'session-a' })
check('命名槽进 named', readRegisters().named['v:note']?.value === '放在命名槽里的东西')
check('命名槽不进 slots', readRegisters().slots['v:note'] === undefined)

// ---------------------------------------------------------------- 多写者
writeRegister({ slot: '焦点', value: { task: 'b 写的焦点' }, by: 'session-b' })
const multiWriter = readRegisters()
check('焦点被两个会话写过时 otherWriter 有值', typeof multiWriter.otherWriter === 'string')
check('otherWriter 是最后那个写者', multiWriter.otherWriter === 'session-b')

// 单写者时不该有 otherWriter —— 换一个干净目录，别让上面的记录混进来。
const singleDir = mkdtempSync(join(tmpdir(), 'songline-registers-2-'))
configureStore({ dataDir: singleDir })
writeRegister({ slot: '焦点', value: { task: '只有一个人写' }, by: 'session-a' })
check('只有一个写者时 otherWriter 为空', readRegisters().otherWriter === undefined)

// ---------------------------------------------------------------- 坏记录
// 必须写在**当前生效**的数据根里。上面刚换过目录，写回旧目录的话
// readRegisters 读的是新目录，这条会永远假绿。
const now = new Date()
const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
mkdirSync(join(singleDir, 'registers', month), { recursive: true })
writeFileSync(join(singleDir, 'registers', month, 'broken-record.json'), '{ 这不是 json', 'utf8')
check('解析不了的记录记进 broken', readRegisters().broken === 1)

rmSync(dataDir, { recursive: true, force: true })
rmSync(singleDir, { recursive: true, force: true })

if (problems.length > 0) {
  console.error(`✗ 寄存器读写验收失败 ${problems.length} 项：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log('✓ 寄存器读写验收通过：过期不隐藏、坑过期消失、清除、命名槽、多写者、坏记录')
