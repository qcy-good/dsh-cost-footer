# 上架与发版：现状与操作手册

市场的插件列表**不在** dshmarket 仓库里。dshmarket 每次打开都实时拉取
[awesome-dsh-plugin.com/plugins.json](https://awesome-dsh-plugin.com/plugins.json)，
数据源是精选列表仓库 [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)——
**一个插件一个 YAML 文件**。

## 一、已经完成的

| 事项 | 状态 |
| --- | --- |
| 插件仓库 | ✅ https://github.com/qcy-good/turn-cost-footer （public，`main`，MIT） |
| 收录条目 | ✅ `data/plugins/qcy-good__turn-cost-footer.yml`（category `usage`） |
| 收录 PR | ✅ #12704 **2026-11-08 已合并**，条目已在 `awesome-dsh-plugin.com` 上线 |
| 安装串 | ✅ `dsh plugin --profile web add github:qcy-good/turn-cost-footer` |
| 仓库 topic | ✅ `dsh-plugin`、`deepseek-harness` |
| 版本说明 | ✅ GitHub Release `v0.2.5`（2026-12-09） |
| 描述修订 | ⏳ PR #21522（把「一律按本地价目表折算」改成「WorkBuddy 下显示积分」），等 CI |
| npm | ❌ 未发布（可选；不发也能上架，只是不显示下载量） |
| 截图 | ⚠️ `assets/footer.png` 仍是旧排版（金额在时间之前），已与新页脚顺序不一致 |

## 二、发一版新代码（三件套，缺一个用户就看不到更新）

1. 改 `package.json` 的 `version`（市场**只**靠这个判断「有新版本」）。
2. 推 `main`。
3. 建同名 GitHub Release（tag `v<version>`，正文写人话）。**Release 正文就是市场弹窗里的「更新内容」**，
   没有 Release 时用户只会看到 commit 标题。

`target_commitish` 必须是 40 位完整 sha（短 sha 会 `422`），正文别超过 4 KB：

```powershell
$env:GCM_INTERACTIVE = "never"
$t = ("protocol=https`nhost=github.com`n`n" | git credential fill) -replace '^.*password=',''
$sha = (git rev-parse HEAD).Trim()
$body = '{"tag_name":"v0.2.0","target_commitish":"' + $sha + '","name":"v0.2.0","draft":false,"prerelease":false,"body":"<这一版改了什么>"}'
Invoke-WebRequest "https://api.github.com/repos/qcy-good/turn-cost-footer/releases" -Method Post `
  -Headers @{ Authorization = "Bearer $t"; 'User-Agent'='dsh-agent' } `
  -Body ([Text.Encoding]::UTF8.GetBytes($body)) -ContentType 'application/json; charset=utf-8' -UseBasicParsing
```

生效延迟：上游 CI 每天 02:23 UTC 抓一次 Release/commit 写进 `updates.json`，本地市场再缓存 1 小时，
所以用户最长 **24 小时**后才看到，不是即时。

> 反过来要小心：版本号没涨但 `main` 有新 commit 时，市场会提示「有新提交」——
> 所以别在不涨版本的提交里改运行代码。

## 三、改市场里的描述（走 PR，人工审核）

描述是**另一份数据**，改它要动上游仓库的一个 YAML，走 PR，CI 要跑 30–56 分钟：

- 只改 `data/plugins/qcy-good__turn-cost-footer.yml`，不要顺手改别人的条目或生成的 README；
- `description.en` 必填、单行、以句号结尾；`description.zh` 可选；容许的键只有
  `url` `name` `category` `description` `icon` `tarball` `file`；
- 描述必须和代码对得上（CI 会核对），不写最高级形容词；含 `": "` 的值要加引号；
- 本仓库 `market\qcy-good__turn-cost-footer.yml` 是它的副本，**两处要保持一致**（本地这份不带注释）。

没有本地 clone 时可以直接用 GitHub API 组装提交（`POST /git/blobs` → `/git/trees` → `/git/commits` → `PATCH /git/refs/heads/<branch>`），
比 `gh` 或临时 clone 都省事；但分支名要用自己的 fork，`base_tree` 必须带上游 `main` 的 tree。

## 四、可选：补一张新截图

`assets/footer.png` 应显示当前排版：

```
用量 580K tok 22:17 · 本轮 ¥0.038 · 今日 ¥1.36 (deepseek-flash)
用量 1.4M tok 23:13 · 本轮 1.85 积分 · 今日 145.88 积分 (minimax-m4)
```

覆盖同名文件即可，`screenshots.json` 不用改；市场 tile 读 `HEAD` 版本，会自己刷新。

```powershell
git add assets/footer.png
git commit -m "docs: refresh footer screenshot"
git push origin main
```

## 五、CI 报错排查

失败信息直接写在 PR 的检查里，在同一分支 push 修复即可，不必重开 PR。

- **只声明了 `dsh.client`** → 必须有 `dsh.bundle`（本仓库已有）。
- **仓库年龄不够** → 只对新仓库生效；`regate.yml` 会每 6 小时自动重跑，不要重开 PR。
- **条目 YAML 不合法** → 多为编码问题（存成 GBK 后中文变乱码并吃掉引号）。UTF-8 无 BOM。
- **动了别人的条目或生成的 README** → 只保留自己那一个文件。
- **`Build` 步骤特别慢**（30–56 分钟）→ 全站构建，属正常排队，不是卡住。

## 六、相关文件

| 文件 | 作用 |
| --- | --- |
| `market/qcy-good__turn-cost-footer.yml` | 提交给精选列表的条目副本（与上游内容一致，不带注释） |
| `market/PR-body.md` | PR 正文草稿 |
| `screenshots.json` | 市场详情页截图声明（1–8 张，仓库内相对路径） |
| `icon.svg` | DSH 插件列表里的图标（市场 tile 另用 `icon:` 字段，需 GitHub 托管的位图） |

## 七、市场怎么判断「有新版本 / 更新内容」（机制）

交接文档只留结论，机制与判定细节在这里：

- **徽标**：按安装串类型判断。`github:` 读 `raw.githubusercontent.com/<repo>/HEAD/package.json` 的 `version`，与本机已装版本比大小；`link:` / `file:` 安装**永不提示**。
- **本机看不到自己的徽标**：本机是 `link:C:/Users/Yang/Desktop/DshPlugin/turn-cost-footer`，市场归为 `linked`，`updateAvailable` 恒为 `false`。判断发版成功要去别人的机器看，或直接查 `awesome-dsh-plugin.com/updates.json`。
- **更新内容**：市场不现场问 GitHub。上游每天 02:23 UTC 由 CI 生成 `updates.json`（每个仓库「最新 Release 正文 + 最近 5 条 commit」，正文截断 4 KB），本地市场再每小时缓存一次，并按用户「已装版本对应的 commit」切一段显示。最长 24 小时才刷到。
- **判定顺序**（`dshmarket\lib\changelog.js`）：有 `release.body` 或 `release.tag` 优先显示「版本说明」，否则「提交记录」，两者都没有则回 `{kind:'none'}`、界面提示「该插件未提供更新说明」。
- **`unreleasedCommit` 分支**（`dshmarket\lib\updates.js`）：版本号没涨但 `main` 有新 commit 时，徽标仍提示「有新提交」——所以别在不涨版本的提交里改运行代码。

## 八、凭据与执行环境坑

- **`raw.githubusercontent.com/.../HEAD/` 有 CDN 缓存**：推送后 100 秒以上仍可能返回旧内容。验证推送结果用 `git show origin/main:<文件>` 或 GitHub API（`/contents?ref=<sha>`），别拿 raw 地址判断「推没推上去」——曾被它骗着以为推送失败。
- **PAT 被吊销后** `git push` 报 `remote: Invalid username or token. Password authentication is not supported for Git Operations.`；重新走浏览器授权时**不要**设 `GCM_INTERACTIVE`（设成 `never` 只能取已有凭据）。
- **匿名调 GitHub API 会被限流**（`API rate limit exceeded`）。查 PR / check 状态要用 `git credential fill` 取到的 `gho_` token 带 `Authorization: Bearer`。
- **PowerShell 5.1 没有 `ProcessStartInfo.ArgumentList`**：跑探针要用 `Start-Process -ArgumentList ... -Wait -NoNewWindow -RedirectStandardOutput/Err`。
- **PowerShell 5.1 不认 `-Encoding utf8NoBOM`**：写无 BOM UTF-8 用 `[System.IO.File]::WriteAllText(<路径>, <内容>, (New-Object System.Text.UTF8Encoding(False)))`；条目 YAML 存成 GBK 会让 CI 报「条目不合法」。
