# probes — 一次性探针（跑完就没人再跑）

只用于**核对会话日志**（`$DSH_HOME/sessions/<slug>/session-<id>/session.v4.jsonl.zstd`），
不参与插件运行，也不在 `package.json` 的 `files` 里。

## 还活着吗

活着，但只在本机需要验证某个判断时才跑。日常发版不需要。

## 为什么是 `.cjs`

包是 `"type": "module"`，`.js` 会按 ESM 加载，`require` 直接报
`ReferenceError: require is not defined in ES module scope`。

## 怎么跑

必须用 DSH 自带的 Electron Node（v24.21.0，才有 `zlib.zstdDecompressSync`）；
PATH 里的 `node` 是 v18.17.0，没有 zstd 函数。PowerShell 5.1 的 `ProcessStartInfo`
没有 `ArgumentList`，所以用 `Start-Process`：

```powershell
$env:ELECTRON_RUN_AS_NODE = "1"
$dir = "<本目录>"
$log = "C:\Users\Yang\.dsh\sessions\<slug>\session-<id>\session.v4.jsonl.zstd"
Start-Process -FilePath $env:DSH_NODE_EXECUTABLE `
  -ArgumentList "`"$dir\dump-types.cjs`" `"$log`"" `
  -Wait -NoNewWindow -RedirectStandardOutput "$dir\types.txt" -RedirectStandardError "$dir\types-err.txt"
Get-Content "$dir\types.txt" -Raw
```

| 脚本 | 一句话用途 |
|---|---|
| `dump-source.cjs` | 打印最后 N 条 `assistant/message` 的 `source` 键与 `usage`（确认 provider / 用量字段名） |
| `dump-steps.cjs` | 按轮次统计 step 范围与提供方（确认 step 从 1 开始、哪几轮是 WorkBuddy） |
| `dump-types.cjs` | 列出日志里出现过的事件类型及次数（确认 `turn/start` 存在） |

`*.txt` 是最后一次跑的输出，可随时删。

## 关键点（别再重新踩）

会话日志是**多个 zstd 帧拼接**的单个文件，没有帧长索引：
按字节 `28 B5 2F FD` 找帧起点（按小端读是 `0xFD 0x2F 0xB5 0x28`，
反序去找一个都找不到），逐帧 `zlib.zstdDecompressSync` 后按行 `JSON.parse`。
