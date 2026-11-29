# dsh-songline —— 会话之间的那一声

**一句话**：每个会话的第一次请求前，先递一条开机简报 —— 上一场干到哪、这一场该先看什么、什么还等着；模型自己用九个工具往回收。

**名字**：鲸在深海里靠歌声认路，一声里带着「我从哪来、要往哪去」。换到会话这边：上个会话做的事不会凭空消失，它留在唱片上，这个会话开头先听一遍。于是叫 `songline`。

## 它做什么

| 方向 | 落点 | 干什么 |
| --- | --- | --- |
| 读侧 | `agent/pre-step`（`step === 1`） | 渲染九段简报，挂在这轮请求最前面：记忆 / 大栈 / 小栈 / 焦点 / 现场 / 规矩 / 卡住 / 队列 / 警示 |
| 写侧 | 九个模型工具 | 让模型自己写回焦点、场景、队列、小栈这些状态 |
| 看侧 | `GET /songline`（Web profile） | 只读面板：寄存器五槽、命名槽、队列、所有会话的小栈，1 秒刷新一次 |
| 去重 | 状态指纹 | 状态没变就不重注入；简报里的时间每秒都在动，拿渲染文本比等于每轮都「变了」 |
| 兜底 | 两层 `try/catch` | 简报是附带信息，渲染失败只记 warning，绝不挡住这一轮 |

简报全空是合法结果，不是故障：`无焦点`、`队列：0 条` 就是它该说的话。

## 安装

确认 `dsh` CLI 可用（`dsh --version`）。装进一个 profile：

```sh
# 从 GitHub（纯 JS，仓库里没有构建步骤，装完就是可运行源码）
# 建议锁到某个提交：后续 push 改不了你实际在跑的东西
dsh plugin --profile web add 'github:plkdz/dsh-songline#<完整 SHA>'
```

**装成包，别用绝对路径挂。** 区别不只在「规范」：挂本地路径或 `link:` 的插件**解析不到 `@deepseek-ai/*`** —— 裸名是从 profile 目录向上找安装后备的，挂到工作区就从工作区向上找，够不到。哪天插件想 import DSH 的包，这两种挂法都得返工。装成包没这个问题。

先别启动，只验组装：

```sh
dsh --profile web --dump-config | grep -n 'dsh-songline'
```

看到一层 `# == dsh-songline` 就对了。然后重启这个 profile 的应用（Web 端就是关掉再重新启动 `dsh`），新开会话才生效。

### 改了代码怎么生效

装的是**包**，不是你正在改的那份工作副本。所以本地改完要走完整条：

```sh
git -C <你的 clone> push
dsh plugin --profile web add 'github:plkdz/dsh-songline#<新提交的 SHA>'
# 然后重启
```

**光重启不够** —— 重启只是重新加载已经装着的那份，而那份还是旧代码。

一个例外：`index.mjs` 那层用带时间戳的动态 `import()` 绕开了 ESM 缓存，改它可能碰一下 profile patch 就生效；但 `store.mjs` / `brief.mjs` / `tools.mjs` 之间是静态 `import`，改它们非得重装 + 重启不可。

### 从本地 checkout 装（不推荐长期用）

```sh
dsh plugin --profile web add ./dsh-songline
```

能用，但上面那条「解析不到 `@deepseek-ai/*`」的限制一样在。适合只想快速看一眼的人。

pnpm ≥10 对 git 依赖默认拒绝执行 `prepare` 脚本；本仓库没有 `prepare`，正常不会要授权。真被要求了就按 pnpm 打印的包键写进 profile 的 `pnpm-workspace.yaml`：

```yaml
allowBuilds:
  dsh-songline: true
```

## 配置

插件的可调项全在 `cordis.patch.yml` 那行的 `config` 里（**代码里没有任何写死的路径**）：

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `workspaces` | `string[]` | `[]` | 只限制**简报注入**的会话范围：cwd 等于其中某项才注入。空数组 = 不过滤，每个会话都注入（提醒会话、群聊会话也会收到）。**它不限制工具** —— 九个工具在 profile 里全局注册，任何会话都能重写同一个数据根 |
| `dataDir` | `string` | `''` | 寄存器 / 队列 / 小栈的数据根；空 = `<DSH_HOME>/state/registers`（`DSH_HOME` 缺省 `~/.dsh`） |
| `briefLines` | `number` | `28` | 简报的目标行数，超了自动压缩（压不下就标「已压缩」并说明压了哪几段） |
| `focusChars` | `number` | `200` | 焦点正文在简报里最多显示多少字；超了标「共 N 字」，全文用 `reg_get 焦点` 取 |
| `focusTtlMinutes` | `number` | `120` | `焦点` 的默认寿命（分钟） |
| `contextTtlMinutes` | `number` | `1440` | `现场` / `规矩` 的默认寿命（分钟） |
| `warnTtlDays` | `number` | `7` | `坑` 的默认寿命（天）；过期后整条不再显示 |
| `takenStaleMinutes` | `number` | `120` | 队列条目认领超过多少分钟，简报标「可能卡住」；`reg_check` 也照这个口径 |
| `panel` | `boolean` | `true` | 是否在 DSH Web 上挂只读面板（`/songline`）。没有 webServer 服务的 profile（headless）本来就挂不上，这个开关是给「有 Web 但不想开着」用的 |

例子（**已经装好的 profile 用 `id` 覆盖，不要再 `insert` 一条同 id 的行** —— patch 是追加语义，`insert` 会多出一条同名行）：

```yaml
- id: songline
  name: dsh-songline
  config:
    workspaces:
      - 'D:\work\my-workspace'
    dataDir: 'D:\work\my-workspace\state\registers'
```

配置写错不会静默：字段类型不对、键拼错、`workspaces` 里塞空白项，Loader 加载这一行时都会直接报出来。

## 简报读的两份外部材料

| 段 | 来源 | 缺了写什么 |
| --- | --- | --- |
| 记忆 | `<workspace>/memory/recent/<YYYY-MM-DD>.md`，取最近 3 天里 `- ` 开头的行 | `记忆：无（没读到记事）` |
| 大栈 | `<workspace>/todos/` 里最新的快照文件 `YYYY-MM-DD_HH-MM_<slug>.md` | `大栈：无（todos/ 里没有快照）` |

这两份东西是插件的**输入约定**，不是它生成的；没有就老实写「无」，不编。

## 九个工具

| 工具 | 干什么 |
| --- | --- |
| `reg_get` | 读五个语义槽 / 命名槽 / 队列摘要；`detail: true` 展开长文 |
| `reg_set` | 写一个槽；`value: null` = 清除（追加一条 `del` 记录，不删文件） |
| `reg_check` | 查一遍自洽性：文件格式、**槽值形状能不能被简报认出来**、id 冲突、`规矩.until` 可解析、`现场` 引用的快照在不在、小栈目录形状、简报行数有没有失控 |
| `stack_push` / `stack_pop` / `stack_peek` | 小栈：压帧、弹顶帧（进 `popped/` 留档）、看全部未弹的帧 |
| `queue_add` / `queue_take` / `queue_done` | 队列：投一条、认领（挪进 `taken/` 并记认领时刻）、完成（挪进 `done/` 带一句说明） |

五个语义槽是中文的：`焦点` / `现场` / `规矩` / `卡住` / `坑`；命名槽以 `v:` 开头，上限 256 个活跃。

### 槽的值怎么写

每个槽在简报里占一行，所以它认的字段是固定的。写成别的形状**不会报错**（宽松写法留着），但不会再被静默吞掉：简报会写「形状认不出」而不是假装没写，`reg_set` 当场回一句提醒，`reg_check` 也会把它列成问题。

| 槽 | 认的形状 |
| --- | --- |
| `焦点` | 字符串，或 `{task, todo, next}` |
| `现场` | `{task, stop, resume}` |
| `规矩` | 字符串，或 `{rule, until}`（`until` 可写带时区的 ISO 时间或「本轮结束」） |
| `卡住` | `{why, since}` |
| `坑` | 字符串数组，或 `[{what, fix}]` |

这张表在代码里只有一份（`brief.mjs` 的 `SLOT_SHAPES`），渲染、写入提示、`reg_check` 三处共用。各写一套的话，迟早出现「写的时候认这个、读的时候认那个」。

## 状态面板

Web profile 起来之后，浏览器开 `http://127.0.0.1:<Web 端口>/songline`（这台机器是 3080）。

**它读的和你写的是一份东西**：五个语义槽、命名槽（带过期标记）、队列各态（带「认领超时」）、
以及所有还留着帧的小栈（按最近写入排序，顶帧在上，带已弹帧数）。小栈最多列 12 个会话 ——
攒了几十个会话时一屏刷不完，多的按最近写入截掉。数据直接来自
`store.mjs` 的 `readRegisters` / `readQueueState` / `readStack` —— 面板和简报不各读一套，
免得哪天出现「面板上写着有焦点、简报却说无焦点」。

**它是只读的。** 写状态只有一条路：九个工具。面板不提供任何写入口，也不碰文件。

**挂在 DSH Web 自己那台服务器上**（`ctx.webServer.register`），不另起进程、不占新端口、
不用管开机恢复；Web 关掉，面板一起消失。没有 webServer 服务的 profile（headless）自动挂不上，
插件其余部分照常工作。

**1 秒轮询。** 数据面就是几十个小 JSON，每秒读一遍比维护一条长连接便宜，也少一类
「连接悄悄断了、页面还显示旧数」的坑。页面只在内容变了的时候重画 —— 否则每次轮询都会
把你展开的详情收回去。

改了面板怎么生效：

| 改的是 | 怎么生效 |
| --- | --- |
| `panel.html` | 刷新页面就好（每次请求都重新读盘） |
| `panel.mjs` | 让 songline 那一行的**有效配置变一次**（比如 `panel: true` → `false` → `true`），热加载重挂插件，不用重装 |
| `impl.mjs` | 同上（入口那层也是带时间戳的动态 `import`） |
| `store.mjs` / `brief.mjs` / `tools.mjs` | 静态 `import`，必须 push → 重装 → 重启 |

顺序的记法就是：**只有入口和面板那两层走带时间戳的动态 `import`，其余没有。**

注意「碰一下 patch 文件」不够：只改注释、改动前后解析出来的有效配置一模一样时，Loader 判定没有变化，
直接跳过这一行，带时间戳的 `import` 也就不会执行（`vendor/loader/src/config/entry.ts:155-160`）。
要的是这一行的配置真的变了。

## 自测

```sh
npm test                 # 九条：形状 / 队列 / 寄存器 / 注入 / 压缩 / 小栈 / 面板 / 汉诺塔 5 / 汉诺塔 4
node tests/hanoi.mjs 6   # 单独跑某一档
```

七类用例都是**拿已知答案对照**，不是随手挑几个输入看它跑不崩：

- `tests/hanoi.mjs` —— 标准递归解当答案。栈实现只要有一处错位（LIFO 顺序、漏帧、`depth` 分配、落盘乱序），回读序列就跟理论解对不上；峰值栈深断言成 `2N−1`。
- `tests/shapes.mjs` —— 槽值形状的用例表：写得不对时，简报、`reg_set` 的提示、`reg_check` 三处都得说出来；写得对时一处都不许多话。
- `tests/queue.mjs` —— 队列六态里的四条主路（投、认领、完成、退回），外加三件「错了不会响」的事：`ageOf` 必须优先 `takenAt`（否则「认领超 2 小时」永远不触发）、坏文件要计数、id 带路径字符一律拒绝。
- `tests/workspace.mjs` —— 注入条件。这一层失败的表现是「简报根本不出现」，比报错难查：配置里的 `D:\a\b` 和 `D:/a/b` 必须互认，子目录不算命中，`workspaces` 为空才不过滤。
- `tests/registers.mjs` —— 读写语义。两条**相反**的规则在这里对着测：过期记录仍留在 `slots`（「三小时前我在这件事上」比「无焦点」有用），但过期的 `坑` 整条消失（它本该已经升级进规则里）。写反了不会报错，只是某天某一段悄悄不见。
- `tests/compress.mjs` —— 压缩两档。内容多时要压，但压掉的只能是可压的：九段一段不少、焦点一个字不动、现场保留真实内容。用 `briefLines` 把阈值压低来逼出档位，不用造巨型数据。
- `tests/panel.mjs` —— 面板数据面与路由。两条**都是「错了不响」**的：空槽和过期槽读歪了，页面只是一片空白；路由注册了没撤干净，patch 热加载时第二次注册同一路径会抛，表现成「碰一下配置整个插件就没了」。用例把「过期仍保留」「dispose 后路由清零」「没有 webServer 时 mounted 为 false」都钉住。

这些用例都写在临时目录里，跑完自己删，不碰真实数据。

## 数据放在哪

```
<dataDir>/
├── registers/<YYYY-MM>/<时间戳>-<槽名>-<nonce>.json   # 一写一文件，只新建不就地改
├── queue/{pending,taken,done,stale,bad,archive}/<id>.json
└── stack/small/<会话ID>/<帧>.json                      # 小栈按会话隔离
```

写入是「先写 `.tmp` 再 rename」，中途被杀不会留下半截 JSON。

## 撤回

```sh
dsh plugin --profile web remove dsh-songline
```

它会同时摘掉依赖和 patch 层；重启后生效。`<dataDir>` 里的数据留着不碍事。

## 排查

| 现象 | 先看哪 |
| --- | --- |
| 装完没任何变化 | `--dump-config` 里有没有 `# == dsh-songline` 层；有层但没简报，看下面两条 |
| `/songline` 打不开 | 这个 profile 有没有 webServer（headless 没有）；`panel` 是不是被关掉了；有没有别的插件先占了 `/songline` 或 `/songline/state`（插件日志里会有 `duplicate route`，面板自己会撤干净再抛，主插件照常工作） |
| 所有请求失败、报 `REQUEST_EXTENSION` | `package.json` 缺 `name` / `version` 会让 `dsh_plugin_packages` 准备失败，整个请求链断掉 |
| 简报没出现 | 会话 cwd 不在 `workspaces` 里；或者这个会话是插件加载前就开着的（新开会话才生效） |
| 简报内容不动了 | 那是去重在工作：状态没变就不重讲。想验证就写一条 `reg_set 焦点` 再看下一轮 |

插件自己的错误只写进 DSH 的日志（`logger.warn` 前缀 `songline:`），不会弹到会话里。

## 已知取舍

- **指纹记在内存**：重启后每个会话多注入一遍简报。换来的是零 zod 依赖。
- **`reg_get` 的读窗口是「本月 + 上月」两层目录**：三个月没动过的命名槽它看不见。
- **焦点正文截断只影响显示**：一个字都不丢，全文随时能取。
- **仓库里没有构建步骤**：`*.mjs` 源码直接就是运行入口，git 安装不需要 `prepare`/`allowBuilds`。
- **小栈允许同名帧**（0.1.13 起）：同一个问题会合法地出现在不同深度上 —— 递归展开时两个父节点都要做同一件事是常事。更早的版本按内容去重，会在一次压多条时**静默吞掉**重复那条：栈少一截，而调用方以为压满了。现在同名照压，只在返回的 `echoed` 里说一声，由调用方自己判断。
- **面板那条路由不过 Web 自己的登录态**（0.2.0 起）：webserver 只绑 `127.0.0.1`，所以只对本机可达。真要连本机都不想让别人开，把 `panel` 设成 `false`。

## 许可

MIT
