/**
 * 会话日志回填：把「插件没看到的那一段」从磁盘日志里补回来。
 *
 * 为什么需要它：插件的实时口径靠订阅 `session/event` 里的 `assistant/message`，
 * 只能看到「插件挂载之后」产生的用量。一轮跑到一半才挂载、或重启/升级之后，
 * 该轮早先的步数全部看不到——实测 turn 68 插件只记到末尾 4 步（0.0168），
 * 而日志全量是 1.4368，差了 85 倍。页脚对这类轮次显示的是残段，用户会认为
 * 「一更新历史就没了」（见 m06933 的原则：升级后历史必须继续显示）。
 *
 * 日志是完整可信源：`~/.dsh/sessions/--<workspace>--/<sessionId>/session.v4.jsonl.zstd`，
 * 每条 `assistant/message` 都带 `data.usage` 与自己的 `time`（峰谷价要逐条算）。
 *
 * 关键约束：
 *  1. 不能阻塞事件循环 —— 用异步 `zlib.zstdDecompress`（Host 内嵌 node 24 有它），
 *     且逐帧解码、逐行解析，不整体 Buffer.concat（单会话解出来有 4800 万字符）。
 *  2. 行可能跨帧 —— 保留行尾残片到下帧再拼。
 *  3. 只补「日志里已结束」的轮次，正在进行的那轮留给实时口径。
 *  4. 子代理会话（`session` 事件里 origin === 'subagent'）不参与：它们的消耗由
 *     上游积分统一计入所属主轮，实时口径也不单独展示。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';

/**
 * 惰性解析 `zlib.zstdDecompress`（Node 22.15+ 才有）。
 *
 * 不在模块顶层 `promisify`：index.js 是静态 import 本文件的，顶层一抛就整个插件加载失败
 * ——缺一个 API 就把页脚一起拖死，代价远大于「回填不工作」。所以这里退化成 null，
 * `scanSession` 见到 null 直接放弃回填，实时口径照常运行。
 */
let zstdDecompress;
function decompressor() {
  if (zstdDecompress !== undefined) return zstdDecompress;
  zstdDecompress = typeof zlib.zstdDecompress === 'function' ? promisify(zlib.zstdDecompress) : null;
  return zstdDecompress;
}

/** zstd 帧魔数 0x28B52FFD。日志是「多帧首尾相接」，没有长度前缀。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const SESSION_FILE = 'session.v4.jsonl.zstd';

/**
 * 找出 sessionId 对应的日志文件。
 *
 * 目录形如 `sessions/<cwd 转义成的目录名>/session-<uuid>/session.v4.jsonl.zstd`，
 * workspace 段由 cwd 推导，所以不能写死——逐个 workspace 目录试。
 */
export function sessionFileOf(dshHome, sessionId) {
  if (!sessionId || /[\\/]/.test(sessionId)) return null;
  const root = path.join(dshHome, 'sessions');
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(root, dir, sessionId, SESSION_FILE);
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch {
      // 这个 workspace 下没有该会话，继续试下一个。
    }
  }
  return null;
}

/** 按魔数切出所有帧的起点；末帧到文件尾。 */
function framesOf(buf) {
  const offsets = [0];
  let at = 0;
  for (;;) {
    const next = buf.indexOf(ZSTD_MAGIC, at + 1);
    if (next < 0) break;
    offsets.push(next);
    at = next;
  }
  return offsets;
}

/**
 * 逐帧异步解码，把每帧解出来的 utf8 文本交给 `onText`。
 *
 * 半截帧（日志正在被追加）解码会失败：回退到「上一个完整帧的起点」再试一次，
 * 仍失败就停下——下次扫描会从新的文件末尾继续。
 */
async function eachText(buf, onText) {
  const unzip = decompressor();
  if (!unzip) return; // 运行时没有 zstd：放弃回填，实时口径照旧。
  const offsets = framesOf(buf);
  let i = 0;
  while (i < offsets.length) {
    let j = i + 1;
    let ok = false;
    for (let tries = 0; tries < 4 && j <= offsets.length; tries += 1) {
      const end = j < offsets.length ? offsets[j] : buf.length;
      const slice = buf.subarray(offsets[i], end);
      try {
        onText((await unzip(slice)).toString('utf8'));
        ok = true;
        i = j;
        break;
      } catch {
        j += 1;
      }
    }
    if (!ok) return;
  }
}

/**
 * 扫描一个会话日志，按轮次汇总用量。
 *
 * 返回 `{ records, subagent, lastTurn }`：
 *  - `records`: Map<turn, { amount, tokens, model, provider, ts, ended }>
 *  - `subagent`: 该会话是不是子代理会话（是则不回填）
 *  - `lastTurn`: 日志里出现过 start 的最大轮次，用来判断「正在跑」
 *
 * `costOf(usage, model, cfg, ts)` 由调用方提供，保证峰谷价与实时口径完全一致。
 */
export async function scanSession(file, costOf) {
  const records = new Map();
  /** compactionId -> turn, paired from `compaction/start` (the summary has no turn). */
  const compactionTurns = new Map();
  const started = new Set();
  const ended = new Set();
  let subagent = false;
  let lastTurn = null;
  let carry = '';

  const handleLine = (line) => {
    if (!line) return;
    // 先做廉价的子串预筛：整行 JSON.parse 是最贵的部分。
    if (
      !line.includes('"assistant/message"') &&
      !line.includes('"compaction/start"') &&
      !line.includes('"compaction/summary"') &&
      !line.includes('"turn/start"') &&
      !line.includes('"turn/end"') &&
      !line.includes('"origin":"subagent"') &&
      !line.includes('"type":"session"')
    ) {
      return;
    }
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const type = event && event.type;
    const data = (event && event.data) || {};
    if (type === 'session') {
      // origin 在事件顶层（实测日志：{"type":"session",...,"origin":"subagent"}），
      // 不在 data 里；两处都认，免得以后上游搬字段就静默失效。
      if (data.origin === 'subagent' || event.origin === 'subagent') subagent = true;
      return;
    }
    if (type === 'turn/start') {
      const turn = Number(data.turn);
      if (Number.isSafeInteger(turn)) {
        started.add(turn);
        if (lastTurn === null || turn > lastTurn) lastTurn = turn;
      }
      return;
    }
    if (type === 'turn/end') {
      const turn = Number(data.turn);
      if (Number.isSafeInteger(turn)) ended.add(turn);
      return;
    }
    /**
     * Fold one usage-bearing event into its turn's record.
     *
     * Both `assistant/message` and `compaction/summary` carry their own usage and
     * are billed separately: the summarizer is a real LLM call whose prompt does
     * not share the conversation prefix, so it lands at full input price. Only
     * counting `assistant/message` under-reports every compacted turn.
     */
    const foldUsage = (turn, usage, model, provider, ts) => {
      if (!usage || typeof usage !== 'object') return;
      const amount = costOf(usage, model, ts);
      if (!Number.isFinite(amount)) return;
      const tokens =
        (Number(usage.inputTokens) || 0) +
        (Number(usage.cacheReadTokens) || 0) +
        (Number(usage.outputTokens) || 0);
      // Beijing day of this event: a turn that crosses midnight must be split,
      // otherwise the whole turn lands on the day it happened to end.
      const day = new Date(Number(ts) + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const prev = records.get(turn);
      if (!prev) {
        records.set(turn, { amount, tokens, model, provider, ts, firstTs: ts, byDay: { [day]: amount } });
      } else {
        prev.amount += amount;
        prev.tokens += tokens;
        prev.ts = ts; // 取本轮最后一条的时间，与实时口径的 agg.ts 一致
        prev.byDay[day] = (prev.byDay[day] || 0) + amount;
        if (model) prev.model = model;
        if (provider) prev.provider = provider;
      }
    };

    if (type === 'assistant/message') {
      const turn = Number(data.turn);
      if (!Number.isSafeInteger(turn)) return;
      const source = (data.message && data.message.source) || {};
      const ts = Number.isFinite(event.time) ? event.time : Date.now();
      foldUsage(turn, data.usage, source.model || null, source.provider || null, ts);
      return;
    }
    if (type === 'compaction/start') {
      const id = data.compactionId;
      const turn = Number(data.turn);
      if (typeof id === 'string' && Number.isSafeInteger(turn)) compactionTurns.set(id, turn);
      return;
    }
    if (type === 'compaction/summary') {
      let turn = Number(data.turn);
      if (!Number.isSafeInteger(turn)) {
        const id = data.compactionId;
        const mapped = typeof id === 'string' ? compactionTurns.get(id) : undefined;
        if (Number.isSafeInteger(mapped)) turn = mapped;
        else if (Number.isSafeInteger(lastTurn)) turn = lastTurn;
        else return;
      }
      const ts = Number.isFinite(event.time) ? event.time : Date.now();
      foldUsage(turn, data.usage, data.model || null, data.provider || null, ts);
      return;
    }
  };

  let buf;
  try {
    buf = await fs.promises.readFile(file);
  } catch {
    return { records, subagent: true, lastTurn }; // 读不到就当没有，直接放弃回填
  }
  if (buf.length === 0) return { records, subagent, lastTurn };

  await eachText(buf, (text) => {
    const chunk = carry + text;
    const lines = chunk.split('\n');
    carry = lines.pop() || ''; // 最后一段可能是半截行，留给下一帧
    for (const line of lines) handleLine(line);
  });
  handleLine(carry);

  // 只有「看到过 turn/end」的轮次才算结束；正在跑的那轮让实时口径自己记，
  // 回填若抢着写会把半截数字定格下来。
  for (const [turn, rec] of records) rec.ended = ended.has(turn);
  return { records, subagent, lastTurn, started: started.size };
}
