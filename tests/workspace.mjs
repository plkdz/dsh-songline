// 注入条件验收：这一场到底该不该收到简报。
//
//   node tests/workspace.mjs
//
// 这一层的失败形式是「简报根本不出现」——比报错难查得多。最典型的坑是路径写法：
// Windows 上 `D:\a\b` 和 `D:/a/b` 是同一个目录，只比小写的话，配置里写成正斜杠
// 就永远匹配不上，而且一个字提示都没有。

import { configure, matchedWorkspace, normalizePath } from '../impl.mjs'

const problems = []
const check = (label, ok) => { if (!ok) problems.push(label) }
const agent = cwd => ({ session: { header: { cwd } } })

// ---------------------------------------------------------------- 归一化本身
check('反斜杠统一成正斜杠', normalizePath('D:\\a\\b') === 'd:/a/b')
check('尾部斜杠去掉', normalizePath('D:\\a\\b\\') === 'd:/a/b')
check('大小写统一', normalizePath('d:/A/B') === 'd:/a/b')
check('中文路径不被改动', normalizePath('D:\\我的 项目') === normalizePath('D:/我的 项目'))

// ---------------------------------------------------------------- 配置反斜杠
configure({ workspaces: ['D:\\my thing\\deepseek_workspace'] })
check('cwd 反斜杠命中', matchedWorkspace(agent('D:\\my thing\\deepseek_workspace')) !== undefined)
check('cwd 正斜杠也命中', matchedWorkspace(agent('D:/my thing/deepseek_workspace')) !== undefined)
check('cwd 大小写不同也命中', matchedWorkspace(agent('d:\\MY THING\\DeepSeek_Workspace')) !== undefined)
check('cwd 尾部斜杠也命中', matchedWorkspace(agent('D:\\my thing\\deepseek_workspace\\')) !== undefined)
check('别的目录不命中', matchedWorkspace(agent('D:\\my thing\\other')) === undefined)
check('子目录不命中原样（只认等于）', matchedWorkspace(agent('D:\\my thing\\deepseek_workspace\\sub')) === undefined)

// ---------------------------------------------------------------- 配置正斜杠（修复前会静默失效）
configure({ workspaces: ['D:/my thing/deepseek_workspace'] })
check('配置正斜杠 × cwd 反斜杠命中', matchedWorkspace(agent('D:\\my thing\\deepseek_workspace')) !== undefined)
check('配置正斜杠 × cwd 正斜杠命中', matchedWorkspace(agent('D:/my thing/deepseek_workspace')) !== undefined)

// ---------------------------------------------------------------- 边界
configure({ workspaces: [] })
check('workspaces 为空 = 不过滤', matchedWorkspace(agent('C:\\anywhere')) !== undefined)

check('cwd 缺失时不注入', matchedWorkspace({ session: { header: {} } }) === undefined)
check('cwd 空串时不注入', matchedWorkspace(agent('')) === undefined)
check('agent 整个缺失时不注入', matchedWorkspace(undefined) === undefined)

if (problems.length > 0) {
  console.error(`✗ 注入条件验收失败 ${problems.length} 项：`)
  for (const p of problems) console.error(`    ${p}`)
  process.exit(1)
}
console.log('✓ 注入条件验收通过：路径归一、正反斜杠互认、只认等于、空配置不过滤')
