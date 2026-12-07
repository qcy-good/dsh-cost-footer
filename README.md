# turn-cost-footer（本轮花费）

在每条助手回复的页脚末尾、时间之后，追加**本轮真实消耗**与累计：

```
用量 3.7M tok 20:26 · 本轮 ¥0.12 · 今日 ¥3.41 (deepseek-flash)     ← 按 token 单价折算（默认）
用量 3.7M tok 20:26 · 本轮 1.85 积分 · 今日 145.88 积分 (minimax-m4) ← 接入 WorkBuddy 时
```

字号跟随页脚时间，与「20:26」等大，不额外抢眼。

![页脚效果](assets/footer.png)

每一行只显示**它自己那一轮**的数字：会话 id 和轮次号从 DOM 上读
（`[data-conversation-session]` / `[data-turn-tail]`），再向 Host 要这一行自己的记录。
查不到就留白，绝不把「全局最后一轮」贴到所有行上。

独立插件：不读取、不修改、也不依赖 `dsh-whale-widget`；成本表、存储、路由都是自己的，
所以鲸鱼插件被禁用、升级甚至卸载都不会影响它。

## 安装

已经随本机 profile 装好（`link:` 指向本目录）。换一台机器时二选一：

```sh
# 从 GitHub 直接装（仓库推送之后）
dsh plugin --profile web add github:qcy-good/turn-cost-footer
```

或把本目录放进 profile 的 `node_modules` 后用插件管理器安装（`plugin_manager install_bundle`）。
上架市场的步骤见 [PUBLISHING.md](PUBLISHING.md)。

## 两种计价模式

插件按本轮 `assistant/message` 的 `source.provider` 自动选择：

| 提供方 | 页脚显示 | 依据 |
| --- | --- | --- |
| WorkBuddy（`workbuddy` / `workbuddy-global`） | `本轮 N 积分 · 今日 M 积分` | 上游 SSE 里的 `credit` 字段 |
| 其他（DeepSeek 账号等） | `本轮 ¥x · 今日 ¥y` | 本地价格表 × 真实 token 用量 |

### WorkBuddy 积分是怎么拿到的

WorkBuddy 是订阅制，上游按「积分 × 模型倍率」扣费，**不提供按 token 的单价**，
所以对它显示人民币只能靠猜——插件改为直接读上游返回的积分。

1. WorkBuddy 插件自己注册了一条只读路由（`auth: anonymous`、仅本机回环）：
   `GET /plugins/dsh-connect-workbuddy/usage?region=cn&detail=fast`。
   本插件每 1 秒读一次其中的 `turnCredits.total`（该次启动以来本机已花的积分）。
2. `turn/start` 时把基线重置为当前累计，`turn/end` 时再读一次取差值，
   就得到「这一轮花了多少积分」。基线立刻落盘，所以中途重挂载或重启不会把
   这一轮的消耗算到下一轮头上。
3. 倍率不需要本插件参与：WorkBuddy 插件拿到 SSE 里的 `credit` 时已经乘过倍率，
   它自己每 6 小时向上游刷新一次倍率表。本插件只做加法，绝不硬编码倍率。
4. 插件在轮次中途挂载（没见到 `turn/start`）时，那一轮如实显示 `本轮 —`，
   不编造数字；子代理会话共用同一个上游累计，其消耗会并入所属主轮次。

页脚上的积分就是上游给出的原数，不加「≈」也不用本地估算：倍率已由 WorkBuddy 插件乘好。
需要留意的是两处口径不同——`turnCredits` 只统计流经本机 Host 的请求，而 WorkBuddy 的
账户余额是每 5 分钟同步一次的上游快照、覆盖你所有终端，两者可以差到两倍左右。
页脚取的是前者（更贴近「这一轮」）。

「今日积分」与「今日人民币」同口径：取当前上游累计减去北京时间当日首次读到的累计，
跨重启保留、包含子代理。上游累计回落（重启或换账号）时自动重置当日基线。

### 人民币是怎么算出来的（用了哪些接口）

**结论先说：不访问任何计费接口或余额接口，也不联网。** 金额完全由本机会话日志里的
真实 token 用量折算而来。

1. **数据源：Host 事件 `session/event`**
   Host 半边订阅 DSH 的会话日志追加事件 `session/event`（签名 `(session, event)`），
   只处理三种事件：
   - `turn/start`：一轮开始，WorkBuddy 模式下取积分基线；
   - `assistant/message`：每次模型调用产生的助手消息，其 `data.usage` 就是服务商响应里
     原样记录的 `TokenUsage`；
   - `turn/end`：一轮结束，做结算。
2. **用量字段（token 都是真实计数，不是按字数估的）**

   | 字段 | 含义 | 计价方式 |
   | --- | --- | --- |
   | `usage.inputTokens` | 未命中缓存的输入 token | × `cacheMiss` |
   | `usage.cacheReadTokens` | 命中缓存的输入 token | × `cacheHit` |
   | `usage.outputTokens` | 输出 token（推理 token 已包含在内，不再重复加） | × `output` |

   模型名取自 `data.message.source.model`，用于在价格表里选档。
3. **折算**：金额 = Σ(各字段 token / 1,000,000 × 对应单价)，单价为「元 / 百万 token」。
   峰时（北京时间工作日 9–12、14–18）单价 × `peakMultiplier`，其余为谷时价。
4. **对外只有一个接口**，而且是本插件自己注册的只读路由，供 Client 半边轮询：
   `GET /turn-cost-footer/turn.json`。没有调用 DeepSeek 的余额 / 账单接口，没有读
   `credentials`，也没有走 `llm` 服务。

实测样例（真实一轮）：`turn 50`，3,025,392 tok，`deepseek-flash` → ¥0.0840。

## 工作原理

**Host 半边**（`index.js`）只依赖会话日志：

- 每收到 `assistant/message`，按上表把该 step 的用量折算成金额并累加到本 Turn；
- 收到 `turn/end` 时结算，`seq` 自增，记录进内存历史表（按 `sessionId + turn` 索引），
  并把最近一轮写入 `$DSH_HOME/.turn-cost-footer.json`（默认 `~/.dsh/.turn-cost-footer.json`），
  所以刷新页面或重启应用后仍能回填最近一轮；
- 子代理会话的轮次只计入「今日消耗」，不会顶掉你正在看的会话页脚；
- WorkBuddy 模式下另起一个 1 秒定时器读积分累计（见上）；
- 只暴露一条只读路由：

```json
GET /turn-cost-footer/turn.json?session=<id>&turn=<n>
{
  "ok": true, "seq": 3, "enabled": true, "showToday": true, "currency": "CNY",
  "scoped": true,
  "turn": 50, "amount": 0.084, "tokens": 3025392, "model": "deepseek-flash",
  "provider": "deepseek-account", "ts": 1793974422671, "reason": "completed",
  "todayUsage": 0.1589,
  "credits": { "available": false, "turn": null, "today": 90.36, "last": null,
               "error": "", "detected": true, "total": 586.19,
               "baseline": 581.94, "todayStart": 495.83, "day": "2026-12-07",
               "origin": "http://127.0.0.1:39935" }
}
```

带 `session` / `turn` 时是「这一行自己的」记录：查不到就返回
`turn/amount/tokens/model/provider` 全为 `null`，**不退回全局最后一轮**。
不带参数时返回磁盘上的最近一轮（`scoped: false`）。

`todayUsage` 与 `credits.today` 是全局口径，任何一行来问都返回同一个数；
`credits.available` 只说明「这一行的 provider 是不是 WorkBuddy、上游积分读到了没有」。
WorkBuddy 行用积分文本显示，`amount` 仍然照算但只作调试参考。
还没有任何一轮真实用量时 `amount` 为 `null`，Client 半边据此不显示角标（绝不编造金额）。

**Client 半边**（`client.js`）每秒轮询一次上面的路由：

- 先枚举页面上每一个 `[data-clock="end"]` 页脚，从它所属的
  `[data-conversation-session]` 和 `[data-turn-tail]` / `[data-chat-turn]` 拿到
  `(会话, 轮次)`，然后**为这一行单独**请求 `?session=…&turn=…`；
- 每个会话「最后那一轮」每 tick 重读（记录在 `turn/end` 之后才落定，今日累计也在涨），
  其余旧行只补查，每 tick 最多 `BACKFILL_PER_POLL = 4` 条；
- 写到 DOM 时把 `span.turn-cost-footer-cost` 插在时间之后
  （`[data-clock="end"]` 行里的 `[class*="endInfo"]`），字号取时间的计算样式；
- 用户消息没有这行页脚，所以永远不会被注入；
- React 重渲染会重建页脚，靠 `MutationObserver` + 120 ms 合并重绘补插；
- 所有选择器集中在 `SELECTORS` 一个对象里，DOM 结构变了只改这一处；
- Host 掉线（插件被停用/卸载）两秒后自动撤掉旧角标。

## 配置

改已安装 patch 行的 `config:` 段（profile 的 `cordis.patch.yml`），或安装前改本包的
`cordis.patch.yml`；改完重启 DSH，或停用/启用该插件行即可生效。

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；`false` 时移除全部角标并停止插入 |
| `showToday` | `true` | 行尾是否附带今日累计金额 |
| `currency` | `CNY` | 显示单位 |
| `peakHours` | `[[9,12],[14,18]]` | 北京时间峰时区间 |
| `peakMultiplier` | `2` | 峰时单价 = 谷时单价 × 该倍率 |
| `weekendValley` | `true` | 周末一律按谷时价 |
| `prices` | 见 patch | 「元 / 百万 token」：`cacheHit`、`cacheMiss`、`output` |
| `debug` | `false` | 每轮结算时在 Host 控制台打印明细 |

`prices` 的键按「模型 id 的最长匹配子串」命中（如 `deepseek-v4-pro`、`deepseek-flash`），
`default` 兜底，因此换了模型也不会算出离谱的金额。

> 注意：`prices` 只影响人民币那一路。WorkBuddy 是订阅制、按积分扣费，
> 给 `minimax-m4` 之类的模型配单价也只会得出一个猜测值，所以插件对 WorkBuddy
> 直接显示积分而不是人民币。

## 自检

数字口径是可验的：包里带一份断言集，不需要装 DSH、不读状态文件、不发请求，秒级跑完。

```powershell
node selftest.mjs
```

6 组 27 条，覆盖单价匹配（最长子串优先）、北京时间峰谷边界（左闭右开）、三档单价与峰时倍率、
推理 token 不重复计、今日积分的三种兜底、人民币日界。红了说明你的 patch `prices` 或峰谷配置
已经和插件的判定逻辑对不上，先别用，把输出贴到 issue。

## 已知限制

- 每一行的记录只留在 Host 内存里（`HISTORY_TURNS = 200` / `HISTORY_SESSIONS = 40`）：
  重启或停用/启用插件之后，只有**之后跑完的轮次**才有角标；更早的旧行留白而不是显示错数。
- 价格表是本地配置，不是账单接口；官方调价时请同步改 `prices`。
- WorkBuddy 积分的累计值只在进程内存里，**重启应用后清零**；「今日积分」靠落盘的当日基线
  （`todayStart`）跨重启续算，重启瞬间的少量误差不可避免。
- 子代理与主会话共用同一个上游积分累计，无法按会话拆分，只能整体并入主轮次。
- 会话没有提供「每条消息」的官方页脚插槽，故采用 DOM 注入；这是选择器集中管理的唯一原因。

## 卸载

在插件管理器里停用该行，或直接移除本包。它不会改动应用里的任何其他文件。
