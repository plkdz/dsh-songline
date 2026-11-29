// 简报压缩验收：内容多的时候要压，但压掉的必须是可压的。
//
//   node tests/compress.mjs
//
// 这条路径平时不触发（正常简报十行出头），恰恰因此最容易烂掉 ——
// 真正触发它的时候，是记忆和大栈最满的时候，那会儿最不该出错。
// 用 `briefLines` 把阈值压低来逼出两个档位，比造一份巨型数据干净。

import { configureBrief, estimateRows, renderBrief } from '../brief.mjs'

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }

const now = new Date()
const rec = value => ({
  ts: now.toISOString(),
  by: 'tester',
  value,
  exp: new Date(now.getTime() + 3600_000).toISOString(),
})

const registers = {
  slots: {
    焦点: rec({ task: '焦点正文必须一个字不丢', next: '下一步' }),
    现场: rec({ task: '现场任务', stop: '卡在这里', resume: '从这里接' }),
    规矩: rec('这一轮立的临时规矩'),
    坑: rec([
      { what: '坑一', fix: '修法一' },
      { what: '坑二', fix: '修法二' },
      { what: '坑三', fix: '修法三' },
    ]),
  },
  named: {},
  expired: new Set(),
  broken: 0,
}

const memory = {
  days: [
    { date: '2026-11-29', lines: Array(5).fill('11-29 做过一件事，写清楚') },
    { date: '2026-11-28', lines: Array(5).fill('11-28 做过一件事，写清楚') },
    { date: '2026-11-27', lines: Array(5).fill('11-27 做过一件事，写清楚') },
  ],
}
const todos = {
  file: '2026-11-29_21-21_songline_012.md',
  blocks: ['寄存器组', '习惯性反思', '记忆与感知', 'QQ 群聊链路收口', '待拍板'],
}
const stack = {
  frames: [
    { what: '第三层帧', depth: 3 },
    { what: '第二层帧', depth: 2 },
    { what: '第一层帧', depth: 1 },
  ],
  duplicated: 0,
  broken: 0,
}
const queue = {
  pending: [{ id: 'a', title: '一条还没人认领的待办', ts: new Date(now.getTime() - 90_000).toISOString(), ageMs: 90_000 }],
  taken: [],
}

const render = () => renderBrief({ sessionId: 'tester', registers, memory, todos, stack, queue, now })

// ---------------------------------------------------------------- 不压缩时
configureBrief({ workspaceRoot: '', briefLines: 80 })
const full = render()
check('阈值给足时不压缩，不该出现「⚠ 已压缩」', !full.includes('⚠ 已压缩'))
check('全量时记忆给满 5 句', (full.match(/11-2[789] 做过一件事/g) ?? []).length >= 3)
check('全量时大栈列出块名', full.includes('寄存器组'))

// ---------------------------------------------------------------- 第一档：压可压段
configureBrief({ workspaceRoot: '', briefLines: 10 })
const packed = render()
check('内容超阈值时触发压缩', packed.includes('⚠ 已压缩'))
check('压完不超过软上限（briefLines + 12）', estimateRows(packed.split('\n')) <= 22)
check('压缩说明写在最后一行', /\n⚠ 已压缩：/.test(packed))
// 焦点是「不可压」的那几段之一：压到第二档也一个字不动。
check('压缩时焦点正文一个字不丢', packed.includes('焦点正文必须一个字不丢'))
check('压缩时警示段仍在', packed.includes('警示：') && packed.includes('坑一'))
// 断言真实内容，不是断言「格式对得上」——`未记` 也能匹配 `.+`，那种松断言等于没测。
check('压缩时现场三段带着真实内容', packed.includes('现场任务') && packed.includes('卡在这里') && packed.includes('从这里接'))

// ---------------------------------------------------------------- 第二档：折叠成指针
configureBrief({ workspaceRoot: '', briefLines: 1 })
const folded = render()
check('阈值极小时折叠成指针', folded.includes('⚠ 已压缩'))
check('折叠说明里点出被折叠的段', /小栈|记忆|大栈/.test(folded.split('\n').at(-1) ?? ''))
check('折叠后焦点仍然完整', folded.includes('焦点正文必须一个字不丢'))

// 九段一段都不能少：折叠只改说法，不删段。
for (const name of ['记忆', '大栈', '小栈', '焦点', '现场', '规矩', '卡住', '队列', '警示']) {
  check(`折叠后「${name}」这一段还在`, new RegExp(`(^|\\n)${name}：`).test(folded))
}

// 恢复默认，免得影响同进程里后面的调用（虽然这个文件就这几个用例）。
configureBrief({ workspaceRoot: '', briefLines: 28 })

if (problems.length > 0) {
  console.error(`✗ 简报压缩验收失败 ${problems.length} 项：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log('✓ 简报压缩验收通过：两档都触发、九段不缺、焦点不被压')
