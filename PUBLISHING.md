# 上架状态 · dsh-cost-footer

> 发版机制（三件套脚本、市场判定规则、PR 与 CI 规则、凭据坑）的**唯一源**在容器里：`..\docs\发版与市场.md`。
> 本文件只记这个插件自己的状态与待办，不复制机制。

## 一、现状

| 项 | 状态 |
|---|---|
| 源码仓库 | `https://github.com/qcy-good/dsh-cost-footer`（public，`main`，MIT） |
| 安装态（本机） | `link:C:/Users/Yang/Desktop/DshPlugin/dsh-cost-footer` → 市场归为 `linked`，**永远看不到自己的「有新版本」徽标** |
| 安装串（对外） | `dsh plugin --profile web add github:qcy-good/dsh-cost-footer` |
| 仓库 topic | `dsh-plugin`、`deepseek-harness` |
| 市场条目 | `data/plugins/qcy-good__dsh-cost-footer.yml`（category `usage`），镜像在 `market/` |
| 收录 PR | **#12704，2026-11-08 已合并**，条目已在 `awesome-dsh-plugin.com` 上线 |
| 描述修订 PR | #21522（2026-12-07，只改 zh/en 描述，把「一律按本地价目表折算」改成「WorkBuddy 下显示积分」） |
| 改名 PR | #22161（2026-12-10，插件改名 `turn-cost-footer` → `dsh-cost-footer`：条目文件与 `url` 改到新仓库名，内容不变，待审） |
| 版本说明 | GitHub Release 跟随 `package.json` 的 `version`；当前版本见 `package.json`，本文件不复述 |
| npm | 不发布（可选；不发也能上架，只是不显示下载量） |

## 二、发一版的摘要

改 `package.json` 的 `version` → 推 `main` → 建同名 Release（tag `v<version>`，正文写人话）。脚本、40 位 sha、4 KB 上限、24 小时生效延迟都在 `..\docs\发版与市场.md` 第 2 节。

## 三、本插件相关文件

| 文件 | 作用 |
|---|---|
| `market/qcy-good__dsh-cost-footer.yml` | 上游条目副本（与上游一致，不带注释） |
| `../docs/market/dsh-cost-footer.md` | PR 正文草稿（容器统一存放） |
| `screenshots.json` | 市场详情页截图声明（1–8 张，仓库内相对路径） |
| `icon.svg` | 插件列表图标（市场 tile 另用 `icon:` 字段，需 GitHub 托管的位图） |
| `assets/footer.png` | 市场详情页截图 |

## 四、待办

- **截图过期**：`assets/footer.png` 仍是旧排版（金额在时间之前、带等号），与现在的页脚顺序不一致。重拍后覆盖同名文件、推 `main` 即可，`screenshots.json` 不用改。
