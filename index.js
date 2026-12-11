/**
 * Host half of dsh-cost-footer.
 *
 * Folds the durable `assistant/message` usage of every Turn into a CNY cost with a
 * local, configurable price table, keeps the most recently completed Turn in memory
 * (and on disk), and serves it to the Client half over a read-only JSON route.
 *
 * Data source: the session log only. `usage.inputTokens` is the uncached input count,
 * `usage.cacheReadTokens` the cache-hit count, `usage.outputTokens` already contains
 * reasoning tokens — adding `reasoningTokens` again would double count.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanSession, sessionFileOf } from './prefill.js';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const STATE_FILE = path.join(DSH_HOME, '.dsh-cost-footer.json');
const ROUTE_PATH = '/dsh-cost-footer/turn.json';
/**
 * WorkBuddy 自己的只读用量路由。`detail=fast` 只返回本地累计，不查远端账户，适合每秒轮询。
 * 倍率由上游在扣费时算好（`turnCredits` 里已是实际扣掉的积分），本插件不做任何换算。
 */
const WORKBUDDY_USAGE_PATH = '/plugins/dsh-connect-workbuddy/usage';
/**
 * 上游 `turnCredits` 是**按 region 分开**的累加器（workbuddy 插件里就是
 * `turnCreditsByRegion[region]`），所以两个区必须各读各的、各记各的今日。
 *
 * 只轮询 `cn` 会踩两个坑（2026-12-08 实测）：
 *  1. 走 `workbuddy-global` 的轮次拿 cn 的累计去取差值，恒等于 0 —— 页脚每行都显示「本轮 0」；
 *  2. 今日积分也只有 cn 一个数，global 的行顶着国内版的钱。
 * 上游国际版用的是 `creditMultiplier: 0` 的免费模型，它的 total 本来就该一直是 0，
 * 那不是「没测到」，是真的没扣——两个区分开记才不会把这种情况误判成故障。
 */
const CREDITS_REGIONS = ['cn', 'global'];
const WORKBUDDY_REGION = 'cn';
const CREDITS_POLL_MS = 1000;
/**
 * 定格积分测不到时，隔多久再读一次。
 *
 * 上游 `turnCredits` 是**按请求**计价的（见 dsh-connect-workbuddy 的 `onUpstreamUsage`），
 * `turn/end` 到达时最后一步的计价可能还没写进累加器，那一拍算出来的差值是 0 或缺失。
 * 等一拍再读，绝大多数情况下就能拿到真实值；等太久则用户已经看着「—」了。
 */
const CREDITS_RETRY_MS = 1200;
/**
 * 定格测不到时最多再等几拍（退避 1.2s → 2.4s → 3.6s，合计约 7 秒）。
 *
 * 上游计价延迟是**秒级**的，一次重试常常仍扑空。用户这时还在读这一轮的回复，
 * 页脚晚几秒补上真实积分，比永久显示「—」好得多。
 */
const CREDITS_RETRY_ATTEMPTS = 3;
/** 落盘「今日积分」的间隔：只为重启后第一拍没有上游读数时能顶上，不需要每秒写盘。 */
const CREDITS_PERSIST_MS = 30000;
/**
 * 每个 session 保留多少轮的结算记录、总共保留多少个 session。
 * 客户端会给可见会话里的**每一行**页脚都要一份自己的记录，所以不能只留最后一轮；
 * 记录会镜像到 state.history 落盘，重启/重挂载后仍能按 session+turn 查回来。
 */
const HISTORY_TURNS = 200;
const HISTORY_SESSIONS = 40;
/**
 * 「本轮积分」记录的格式版本，写在每条记录的 `creditsVer` 上。
 *
 * 0.2.1 及以前的记录里，creditsTurn 是用「跨进程的累计基线」算的，可能是跨重启的荒谬差值
 * （踩过：显示「本轮 70.41」）。带这个标记的才是「定格当时、本进程内实测的差值」，
 * 换进程不会让它失效——所以升级后继续保留，不再清空。
 */
export const CREDITS_VER = 2;
/**
 * Version of the per-turn cost computation persisted with each history record.
 *
 * Bump it whenever the set of billed events changes: v2 adds
 * `compaction/summary`; v3 adds the per-day split (`byDay`) for turns that
 * cross midnight; v4 adopts `byDay` on records whose amount already matched the
 * log (the settled path used to drop it). Records from an older version are
 * marked unverified on load so the next row query re-scans the log.
 */
export const COST_VER = 4;

/**
 * 纯函数：把 `delta`（窗口内本区总共涨了多少积分）按 token 占比分给本轮。
 *
 * 抽出来单独导出是为了能被 selftest 直接测——并发分摊是这次改动的核心，
 * 它错了页脚就会安静地报错数，比报 null 更难发现。
 *
 * 规则：
 *  - 没有别人（`others` 为 0）→ 比例 1，原样返回 `delta`（无并发时就是精确差值）；
 *  - 自己和别人都是 0 token → 无从分摊，返回 null（不猜）；
 *  - 比例钳在 [0,1]：本轮最多只能分走整个窗口的增量，不可能更多。
 */
export function allocateByShare(delta, mine, others) {
  if (!Number.isFinite(delta) || delta < 0) return null;
  if (delta === 0) return 0;
  const own = Math.max(0, num(mine, 0));
  const rest = Math.max(0, num(others, 0));
  if (own + rest <= 0) return null;
  return delta * Math.min(1, own / (own + rest));
}
/**
 * 会话日志回填的缓存窗口。
 *
 * 只在「客户端问到的某一行，Host 手上没有记录」时才去扫那个会话的日志（见 prefill.js），
 * 扫到的结果按会话缓存：客户端一次滚出十几行只会触发一到两次扫描，而不是每行一次。
 * 窗口内再问同一会话直接命中缓存；过期后允许重扫，用于接手「插件挂载之后才结束」的轮次。
 */
const BACKFILL_TTL_MS = 60000;
/** 同时最多扫几个会话的日志，避免一次滚屏把磁盘 IO 打满。 */
const BACKFILL_CONCURRENCY = 1;
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
};

/** CNY per million tokens, valley price. Peak = valley * peakMultiplier. */
export const DEFAULT_CONFIG = {
  enabled: true,
  showToday: true,
  currency: 'CNY',
  peakHours: [
    [9, 12],
    [14, 18],
  ],
  peakMultiplier: 2,
  weekendValley: true,
  prices: {
    default: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
    'deepseek-v4-pro': { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
  },
  /**
   * 插件没亲眼看到的轮次（挂载前、重启/升级前）从会话日志回填。
   * 关掉它这些行就退回「本轮 —」，所以默认开。
   */
  backfill: true,
  debug: false,
};

function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
}

/** 这条结算记录里的积分值是否来自「定格当时本进程实测」（见 CREDITS_VER）。 */
function hasCreditsVer(record) {
  return Boolean(record) && num(record.creditsVer, 0) >= CREDITS_VER;
}

/**
 * 把落盘的一条历史记录归一成内存形状；不合法（没有 session/turn/金额）返回 null。
 *
 * 积分值的取舍与 state.last 同口径：没有 CREDITS_VER 标记的记录，其 creditsTurn 是
 * 老版本在「跨进程基线」上算的，可能是荒谬值（踩过：重启后某行显示「本轮 70.41」），
 * 直接丢弃；带标记的是定格当时的真实差值，换进程也有效，必须保留——否则重启/升级后
 * 每一行都变成「本轮 —」，把已经算出来的数丢掉。
 */
/**
 * 残段标记的三态语义（`partial`）：
 *   true  —— 已知是残段（该轮起跑时插件不在场，只记到尾巴），等待回填抬成全量；
 *   false —— 已核实：金额就是该轮全量，别再为它扫日志；
 *   null  —— 未核实：老状态文件里没有这个字段（升级前的记录），必须核一次才知道。
 *
 * 为什么需要第三态：0.2.2 及更早落盘的记录一律没有 `partial`，其中 turn 68 就是残段
 * （0.0168 对日志全量 1.4368）。若把「缺字段」当 false，恰恰是最该修的历史行永远抬不动——
 * 正是用户 m06933 说的「一更新全没了」。所以缺字段按 null 处理，由回填核一次再定型。
 */
export function truthOfPartial(value) {
  if (value === true) return true;
  if (value === false) return false;
  return null;
}

export function historyRecordOf(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (!str(rec.sessionId, '') || !Number.isFinite(num(rec.turn, null))) return null;
  if (!Number.isFinite(rec.amount)) return null;
  const creditsVer = num(rec.creditsVer, 0);
  const byDay = {};
  if (rec.byDay && typeof rec.byDay === 'object') {
    for (const [d, v] of Object.entries(rec.byDay)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(v) && v >= 0) byDay[d] = v;
    }
  }
  return {
    sessionId: str(rec.sessionId, ''),
    turn: num(rec.turn, null),
    amount: rec.amount,
    tokens: num(rec.tokens, null),
    model: str(rec.model, null),
    provider: str(rec.provider, null),
    ts: num(rec.ts, null),
    reason: str(rec.reason, null),
    creditsTurn: creditsVer >= CREDITS_VER ? num(rec.creditsTurn, null) : null,
    creditsVer,
    costVer: num(rec.costVer, 0),
    // 逐日拆分（跨午夜的一轮），老记录为空对象，走旧的整轮归日口径。
    byDay,
    // 残段标记也要落盘（三态见上）：重启后若只剩这条残段，仍要能被回填抬成全量。
    partial: truthOfPartial(rec.partial),
  };
}

/**
 * 回填对「本机已有记录」的处理：把残段抬成全量，或返回 null 表示不动它。
 *
 * 为什么需要：日志是同一轮的全量重算，只会更全不会更少；而插件中途挂载/重启时，
 * 该轮只记到末尾几步（踩过 turn 68：实时 0.0168 对日志全量 1.4368，差 85 倍）。
 * 所以「日志更大」就是补差的正当理由。严格用 `>`，抬过一次后金额相等便不再抬（幂等）。
 *
 * 残段里哪怕带积分也是按残段算的，宁可留空也不要错值，所以 creditsTurn 一律清空。
 * 金额相等或更小一律不动：已有记录多半来自实时口径，带积分、比日志齐全。
 */
export function raisedRecordOf(known, rec) {
  if (!known || !rec) return null;
  if (!Number.isFinite(rec.amount) || !Number.isFinite(known.amount)) return null;
  if (!(rec.amount > known.amount)) return null;
  return {
    ...known,
    amount: rec.amount,
    tokens: num(rec.tokens, known.tokens),
    model: str(rec.model, null) || known.model,
    provider: str(rec.provider, null) || known.provider,
    ts: num(rec.ts, known.ts),
    creditsTurn: null,
    creditsVer: CREDITS_VER,
    costVer: COST_VER,
    // 日志扫描按事件时间拆好的逐日金额；抬残段时一并换上。
    byDay: rec.byDay,
    // 抬过之后金额就是该轮日志的全量（只抬 ended 的轮次），不再是残段。
    partial: false,
  };
}

function normalizePrices(raw) {
  const prices = { ...DEFAULT_CONFIG.prices };
  if (!raw || typeof raw !== 'object') return prices;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    const base = prices[key] || prices.default;
    prices[key] = {
      cacheHit: num(value.cacheHit, base.cacheHit),
      cacheMiss: num(value.cacheMiss, base.cacheMiss),
      output: num(value.output, base.output),
    };
  }
  if (!prices.default) prices.default = { ...DEFAULT_CONFIG.prices.default };
  return prices;
}

export function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const hours = Array.isArray(src.peakHours)
    ? src.peakHours.filter(
        (row) =>
          Array.isArray(row) &&
          row.length === 2 &&
          Number.isFinite(row[0]) &&
          Number.isFinite(row[1]),
      )
    : DEFAULT_CONFIG.peakHours;
  return {
    enabled: src.enabled !== false,
    showToday: src.showToday !== false,
    currency: str(src.currency, DEFAULT_CONFIG.currency),
    peakHours: hours.length > 0 ? hours : DEFAULT_CONFIG.peakHours,
    peakMultiplier: num(src.peakMultiplier, DEFAULT_CONFIG.peakMultiplier),
    weekendValley: src.weekendValley !== false,
    prices: normalizePrices(src.prices),
    backfill: src.backfill !== false,
    debug: src.debug === true,
  };
}

/**
 * 模型 id → 用户该看到的显示名。
 *
 * 会话日志里 `source.model` 写的是**内部路由 id**，不是产品名：原生 DeepSeek 一律
 * 记成 `deepseek-flash`（实测 16 个会话里 11829 条），页脚照抄就会显示
 * 「(deepseek-flash)」——像个小写别名，用户认不出这是 DeepSeek-V4.1-Flash。
 * 映射表取自 DSH 自己的模型目录（asar 里 `dsh-llm-deepseek-account` 的
 * `DEFAULT_MODELS`：`{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }`）。
 *
 * 表里没有的 id 原样返回：宁可显示一个陌生 id，也不能猜错成别的模型。
 */
const MODEL_DISPLAY = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4.1-flash-sg': 'DeepSeek-V4.1-Flash',
  'minimax-m4': 'MiniMax-M4',
};

export function modelDisplayName(model) {
  const id = String(model || '').trim();
  if (!id) return null;
  return MODEL_DISPLAY[id.toLowerCase()] || id;
}

/** Longest matching model-id substring wins; `default` is the fallback. */
export function priceFor(model, prices) {
  const id = String(model || '').toLowerCase();
  let bestKey = '';
  for (const key of Object.keys(prices)) {
    if (key === 'default') continue;
    const needle = key.toLowerCase();
    if (needle && id.includes(needle) && needle.length > bestKey.length) bestKey = key;
  }
  return (bestKey ? prices[bestKey] : null) || prices.default;
}

/** Beijing (UTC+8) calendar parts, independent of the host time zone. */
export function beijingParts(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return {
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    weekday: d.getUTCDay(),
  };
}

export function isPeak(cfg, ts) {
  const { hour, weekday } = beijingParts(ts);
  if (cfg.weekendValley && (weekday === 0 || weekday === 6)) return false;
  return cfg.peakHours.some(([from, to]) => hour >= from && hour < to);
}

export function costOf(usage, model, cfg, ts) {
  const price = priceFor(model, cfg.prices);
  if (!price) return null;
  const factor = isPeak(cfg, ts) ? cfg.peakMultiplier : 1;
  const hit = (num(usage.cacheReadTokens, 0) / 1e6) * price.cacheHit * factor;
  const miss = (num(usage.inputTokens, 0) / 1e6) * price.cacheMiss * factor;
  const out = (num(usage.outputTokens, 0) / 1e6) * price.output * factor;
  const amount = hit + miss + out;
  return Number.isFinite(amount) ? amount : null;
}

/**
 * 「今日积分」口径。抽成纯函数是为了能被 `selftest.mjs` 断言：
 * 这条口径踩过一次坑（把 today 挂在 useCredits 后面 → 普通轮次把它抹成 null），
 * 靠肉眼核路由输出没查出来，是断言能拦的那类错。
 *
 * live  = 进程内读数 { total, todayStart, committed }（available 故意不参与判断）
 * saved = 落盘的上一次今日值 { day, today }
 *
 * committed 是「前几个上游进程今天已经计入的积分」。上游 turnCredits 是 workbuddy
 * 插件进程内存里的累加器，DSH 一重启就从 0 重来；只算 total − todayStart 的话，
 * 重启后「今日」会缩水成重启之后的那一小段（踩过：重启后显示 0.00）。
 */
export function creditsTodayOf(live, saved, now) {
  // 用「最后一次读到的」累计就行：轮询偶发失败时 available 会翻成 false，但 total
  // 还留着上一次的真实读数，不该因为一次抖动就把「今日」抹掉。
  if (live && Number.isFinite(live.total) && Number.isFinite(live.todayStart)) {
    const committed = Number.isFinite(live.committed) ? live.committed : 0;
    const value = committed + (live.total - live.todayStart);
    return value >= 0 ? value : null;
  }
  // Host 刚重启、还没读到第一笔：退回上次落盘的今日值（与今天的自然日相符时）。
  if (saved && saved.day === beijingParts(now).day && Number.isFinite(saved.today)) {
    return saved.today;
  }
  return null;
}

/** 人民币「今日累计」：跨北京时间 00:00 归零而不是继续累加。 */
export function todayAfter(state, amount, ts) {
  const day = beijingParts(ts).day;
  if (state.todayDay !== day) return { todayDay: day, todayAmount: amount };
  return { todayDay: day, todayAmount: num(state.todayAmount, 0) + amount };
}

/**
 * 人民币「今日累计」：把当天所有轮次记录的金额求和（以每条记录自己的 `ts` 归到北京日）。
 *
 * 为什么不再用增量累加器（`todayAfter`）：它只在「实时定格一轮」时被调用，
 * 而 `runBackfill` 从会话日志补回来的轮次（插件挂载前就已结束的那些，以及
 * 残段被抬成全量时的新金额）根本不经过它。实测 2026-12-08 当天 9 轮里 8 轮来自回填，
 * 累加器只剩最后一轮的 ¥4.876，真实是 ¥11.195——少算近 6 元。这正是用户
 * m06933 那条原则的变种：数字看着在，其实少了。
 *
 * 改成从 history 派生之后：回填新轮、残段抬全量，今日都自动跟着变；而且重复调用
 * 不累加，天然幂等，不会因为重挂载或重新扫日志把同一轮算两遍。
 *
 * 但「幂等」只挡住了同一 session+turn 的重复，挡不住**同一批事件出现在两个 session 里**：
 * DSH 的种子会话（日志首行 `isSeeded: true`）是另一会话的完整副本，它的 `assistant/message`
 * 事件与原会话逐条相同（`time` 精确到毫秒、`usage` 完全相同）。`runBackfill` 按 sessionId
 * 记录，于是同一轮被算两次。实测 2026-12-08：页脚 ¥36.35，而扫全部日志按事件去重后是
 * ¥19.65——虚高 86%。所以这里再按 (ts, tokens, amount) 去一次重。
 *
 * 有界性：history 本身有上限（每会话 HISTORY_TURNS 轮，落盘快照 HISTORY_TURNS*4 条），
 * 所以这里不会无界遍历。
 */
export function todayFromHistory(records, now, provider) {
  const day = beijingParts(now).day;
  // 同一「事件」只算一次：种子会话（isSeeded）的日志是另一会话的完整副本，
  // 回填会把它按不同 sessionId 再记一遍。用 (ts, tokens, amount) 做事件指纹——
  // 时间戳精确到毫秒，两个真实不同轮次撞在同一毫秒且 token 数完全相同的概率可以忽略，
  // 而副本的特征恰恰是这三者全等。
  const seen = new Set();
  let sum = 0;
  for (const rec of records || []) {
    if (!rec || !Number.isFinite(rec.amount)) continue;
    // 没有 ts 的记录无法归日，宁可不算也不猜成「今天」。
    if (!Number.isFinite(rec.ts)) continue;
    // 按渠道分开算：原生 DeepSeek 的一行不该顶着 WorkBuddy 的钱。
    // 不传 provider 时保持旧的全渠道合计（诊断/自检用）。
    if (provider !== undefined && provider !== null && rec.provider !== provider) continue;
    const key = `${rec.ts}|${rec.tokens}|${rec.amount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 优先用逐日拆分：一轮跨午夜时，只有落在当天的那部分才算今天。
    // 老记录没有 byDay，退回「整轮记在定格日」的旧口径。
    if (rec.byDay && typeof rec.byDay === 'object' && Number.isFinite(rec.byDay[day])) {
      sum += rec.byDay[day];
    } else if (beijingParts(rec.ts).day === day) {
      sum += rec.amount;
    }
  }
  return sum;
}

/**
 * 「今日积分」：当天各轮定格下来的 `creditsTurn` 之和。
 *
 * 为什么不再用「上游累计 − 当日基线」：上游 `turnCredits` 是 workbuddy 插件**进程内存**
 * 里的累加器，DSH 一重启就从 0 重来。2026-12-08 17:10 重启后，那个累加器只剩重启后的
 * 0.57，而当天真正扣掉的积分早已累计到一百多——页脚于是显示「本轮 31.94 · 今日 0.57」，
 * 本轮比今日还大，一眼就假。
 *
 * 改用每轮自己的 `creditsTurn`（定格当时的真实差值，带 CREDITS_VER 标记、随 history 落盘）
 * 求和：与人民币「今日」同一套派生方式，重启/重挂载都不丢，而且天然满足「今日 ≥ 本轮」。
 *
 * 已知边界：回填出来的轮次（会话日志里只有 token、没有积分）`creditsTurn` 是 null，
 * 不计入。所以「今日积分」只覆盖插件在场时结束的轮次——这是诚实的下界，不编数。
 */
export function creditsTodayFromHistory(records, now, provider) {
  const day = beijingParts(now).day;
  const seen = new Set();
  let sum = 0;
  let measured = 0;
  for (const rec of records || []) {
    if (!rec) continue;
    if (!Number.isFinite(rec.creditsTurn)) continue;
    if (!Number.isFinite(rec.ts)) continue;
    if (beijingParts(rec.ts).day !== day) continue;
    if (provider !== undefined && provider !== null && rec.provider !== provider) continue;
    // 没有 CREDITS_VER 的老记录是在「跨进程基线」上算的，可能是荒谬值，不能信。
    if (!(num(rec.creditsVer, 0) >= CREDITS_VER)) continue;
    const key = `${rec.ts}|${rec.tokens}|${rec.creditsTurn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sum += rec.creditsTurn;
    measured += 1;
  }
  // 一轮都没测到时要能和「真的花了 0 积分」区分开：返回 null 让调用方回退到别的口径。
  return measured > 0 ? sum : null;
}

/**
 * 「当日」人民币：该轮所在北京日、**截至该轮结束**的累计。
 *
 * 为什么需要：页脚的历史行此前显示的是 `currentTodayAmount`——请求那一刻的今日累计。
 * 跨过北京时间 00:00，昨天所有行立刻变成「今日 0.00」，数字没算错，是标签锚错了
 * （用户 m01390：昨天的行应该保持显示当时的情况）。所以老行改口径为「该轮所在日、
 * 截至该轮」，标签由客户端换成「当日」。
 *
 * 与 todayFromHistory 同一套事件指纹去重：种子会话副本仍只算一次。
 */
export function dayFromHistory(records, at, provider) {
  if (!Number.isFinite(at)) return null;
  const day = beijingParts(at).day;
  const seen = new Set();
  let sum = 0;
  for (const rec of records || []) {
    if (!rec || !Number.isFinite(rec.amount) || !Number.isFinite(rec.ts)) continue;
    // 只算「到这一轮为止」：同一轮之后的轮次不能算进这一行的当日累计。
    if (rec.ts > at) continue;
    if (beijingParts(rec.ts).day !== day) continue;
    if (provider !== undefined && provider !== null && rec.provider !== provider) continue;
    const key = `${rec.ts}|${rec.tokens}|${rec.amount}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 逐日拆分优先：跨午夜的一轮只把落在这一天的部分算进来。
    if (rec.byDay && typeof rec.byDay === 'object' && Number.isFinite(rec.byDay[day])) {
      sum += rec.byDay[day];
    } else if (beijingParts(rec.ts).day === day) {
      sum += rec.amount;
    }
  }
  return sum;
}

/**
 * 「当日」积分：同上，但只取定格了 `creditsTurn` 的轮次。
 *
 * 回填轮次（会话日志里只有 token、没有积分）不计入——这是诚实的下界，与「今日积分」
 * 同一个已知边界（见 creditsTodayFromHistory 注释）。
 */
export function creditsDayFromHistory(records, at, provider) {
  if (!Number.isFinite(at)) return null;
  const day = beijingParts(at).day;
  const seen = new Set();
  let sum = 0;
  let measured = 0;
  for (const rec of records || []) {
    if (!rec) continue;
    if (!Number.isFinite(rec.creditsTurn)) continue;
    if (!Number.isFinite(rec.ts)) continue;
    if (rec.ts > at) continue;
    if (beijingParts(rec.ts).day !== day) continue;
    if (provider !== undefined && provider !== null && rec.provider !== provider) continue;
    // 没有 CREDITS_VER 的老记录是在「跨进程基线」上算的，可能是荒谬值，不能信。
    if (!(num(rec.creditsVer, 0) >= CREDITS_VER)) continue;
    const key = `${rec.ts}|${rec.tokens}|${rec.creditsTurn}`;
    if (seen.has(key)) continue;
    seen.add(key);
    sum += rec.creditsTurn;
    measured += 1;
  }
  return measured > 0 ? sum : null;
}

/**
 * 判定「本区是否免费」，并决定这个结论要不要跨重启沿用。
 *
 * 背景：`turns` 和 `total` 一样是上游进程内存里的累加器，DSH 一重启就双双归零。
 * 若只看「这一次读数」，重启后第一拍是 `turns=0, total=0` → 判不出免费 →
 * 国际版那行立刻退回人民币折算（踩过 2026-12-08 21:01：重启后页脚又显示
 * 「本轮 ¥0.84 · 今日 ¥6.11」，而重启前它明确是「本轮免费」）。
 *
 * 三条规则，优先级从高到低：
 *  1. `total > 0` → 明确扣了费，**立刻取消**免费。这条最重要：宁可多显示一次金额，
 *     也不能把真扣了钱的行说成免费。
 *  2. `total === 0 && turns > 0 && unknownTurns === 0` → 确认免费，记下「哪一天、
 *     哪个账号」，供重启后恢复。
 *  3. 其余（尤其重启后的 `turns === 0`）→ 这一拍什么都证明不了，**保持原判断**；
 *     但原判断只在「同一天 + 同账号」时才算数，否则重新判为不免费。
 *
 * 返回 `{ free, day, account }`，`day`/`account` 是「免费结论的出处」。
 */
export function freeDecisionOf(input) {
  const total = num(input && input.total, null);
  const turns = num(input && input.turns, null);
  const unknownTurns = num(input && input.unknownTurns, null);
  const account = str(input && input.account, '');
  const day = str(input && input.day, '');
  const currentFree = Boolean(input && input.currentFree);
  const currentDay = str(input && input.currentDay, '');
  const currentAccount = str(input && input.currentAccount, '');
  // 规则 1：扣了钱就立刻取消免费，不留任何"上次说是免费"的余地。
  if (Number.isFinite(total) && total > 0) {
    return { free: false, day: '', account: '' };
  }
  // 规则 2：这一拍就够证明免费。
  if (total === 0 && Number(turns) > 0 && Number(unknownTurns) === 0) {
    return { free: true, day, account };
  }
  // 规则 3：这一拍证明不了（典型：刚重启，turns 还是 0）。沿用原判断，但要校验出处。
  const stillValid =
    currentFree &&
    currentDay === day &&
    (!currentAccount || !account || currentAccount === account);
  return stillValid
    ? { free: true, day: currentDay, account: currentAccount }
    : { free: false, day: '', account: '' };
}

/**
 * 定案「这一轮花了多少积分」。
 *
 * 首选**差值**（本轮起跑时的累计 → 现在），它不含两轮之间的空闲消耗，最准。
 * 但差值需要一条可信基线；插件在轮次中途挂载（重挂载插件、重启后接着跑）时没有
 * turn/start，差值就无从算起（踩过 2026-12-08 21:48：baseline=6.81 而实时 total=23.6，
 * 差出 16.8 积分，把好几轮算成一笔）。
 *
 * 这时退到**上游自报的本轮值** `turnCredits.last`：那是上游对**最近一次请求**实际扣掉的
 * 积分，本来就是「这一轮最后一步」的答案，不需要任何基线。它比差值粗（一轮多次请求时
 * 只反映最后一次），但**永远能给出一个真实的、不是编出来的数**——比显示「—」有用得多。
 *
 * 优先级：可信差值 > 上游自报 last > 本区确认免费时的 0 > null（显示「—」）。
 *
 * 返回 `{ value, source }`，`source` 用于日志与 tooltip 说明这个数是怎么来的。
 */
export function turnCreditsOf(input) {
  const delta = num(input && input.delta, null);
  if (delta !== null && delta > 0) return { value: delta, source: 'delta' };
  const last = num(input && input.last, null);
  if (last !== null && last > 0) return { value: last, source: 'last' };
  // 差值是 0 且本区确认免费：0 是上游亲口报的实测值，可以如实写 0。
  if (input && input.zeroCredit && (delta === 0 || last === 0)) {
    return { value: 0, source: 'free' };
  }
  // 差值恰为 0 但本区未确认免费：上游还没计价，别把「未知」说成 0。
  return { value: null, source: 'unknown' };
}

/**
 * 多次读数后定案「这一轮到底花了多少积分」。
 *
 * 为什么需要它：上游计价比 `turn/end` 晚（`turnCredits` 按请求累加），定格那一拍常常
 * 读到 0 或读不到。所以会退避重读几次，每次的结果都要按同一套规则收敛，否则会出现
 * 「先读到 0 就认定免费」「重试把 null 变成 0」这类错。
 *
 * 规则（`samples` 按时间顺序，最后一个是最近一次读数）：
 *  1. 出现过**正数** → 取最近一个正数（真实扣费，最可信）。
 *  2. 全部是 0 且本区**未确认免费** → 返回 `null`（还不知道，页脚显示「—」）。
 *     把 0 当答案是错的：上游可能只是还没计价。
 *  3. 本区已确认免费 → 返回 0（那 0 是上游亲口报的实测值）。
 *  4. 读不到（`null`）夹杂其中 → 只要有正数就取正数；否则 `null`。
 */
export function settleCredits(samples, zeroCredit) {
  const list = Array.isArray(samples) ? samples : [];
  let last = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const value = num(list[i], null);
    if (value !== null && value > 0) {
      last = value;
      break;
    }
  }
  if (last !== null) return last;
  // 没有任何正数：只有「本区确认免费」才能把 0 当成答案。
  if (zeroCredit && list.some((v) => num(v, null) === 0)) return 0;
  return null;
}

/**
 * 判断落盘的 `proc` 与当前进程是不是同一个。
 *
 * 不能直接比字符串：`started` 由 `Date.now() - uptime()*1000` 推出，天生带毫秒级误差。
 * 即使已经用 `Symbol.for` 缓存了本进程的值，**落盘的那一份**是上一个模块实例算的，
 * 两者可能差 1~2 毫秒（踩过：`40996-1796721010881` vs `40996-1796721010880`）。
 * 字符串比较会把同一个 Host 进程判成「重启」，于是当日已计的 committed 被重复并入
 * （2026-12-08：1.71 = 3 × 0.57，每重挂载一次加一遍）。
 *
 * 所以按 pid + 启动时刻容差比较：pid 不同必然换了进程；pid 相同且启动时刻相差
 * 在 3 秒内，就是这个进程的同一个启动时刻。
 */
export function sameHostProc(savedProc, currentProc) {
  const a = str(savedProc, '');
  const b = str(currentProc, '');
  if (!a || !b) return false;
  if (a === b) return true;
  const parse = (id) => {
    const m = /^(\d+)-(\d+)$/.exec(id);
    return m ? { pid: m[1], started: Number(m[2]) } : null;
  };
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return false;
  if (left.pid !== right.pid) return false;
  return Math.abs(left.started - right.started) <= 3000;
}

function emptyState() {
  return {
    seq: 0,
    last: null,
    todayDay: '',
    todayAmount: 0,
    credits: null,
    creditsByRegion: null,
    history: [],
  };
}

/**
 * 本 Host 进程的标识：`pid-进程启动时刻`。
 *
 * 两个部分在同一个进程内都不变，所以插件在同一个 Host 里被重挂载时标识不变（重挂载
 * 不会清空上游累加器，若换了标识就会把已经计过的一段再计一遍）；换了进程则至少 pid
 * 或启动时刻有一个不同。不用随机数：随机数在每次 apply 时都会变，等于把重挂载误判成
 * 重启。
 */
function hostProcId() {
  /**
   * 结果必须**每个进程只算一次**，缓存在 `process` 上而不是模块作用域里：
   * 插件每次 apply 都重新 import，模块作用域的缓存活不过一次重挂载，而 `process`
   * 是真正的进程级对象。
   *
   * 为什么非要缓存：`Date.now() - uptime()*1000` 只能精确到毫秒，两次调用之间
   * 抖动 1 毫秒就会算出不同的启动时刻。踩过（2026-12-08）：落盘 `proc` 是
   * `40996-1796721010881`，重挂载后算成 `40996-1796721010880`，于是同一个 Host
   * 进程被当成「换了进程」——上游累加器被误以为归零，基线不恢复、当日已计的那一段
   * 被重复并入 committed，页脚数字跟着乱。
   */
  const KEY = Symbol.for('dsh.cost-footer.procId');
  if (typeof process[KEY] === 'string' && process[KEY]) return process[KEY];
  const started = Math.round(Date.now() - process.uptime() * 1000);
  process[KEY] = `${process.pid}-${started}`;
  return process[KEY];
}

/**
 * 由「这一次读到的上游累计」推出新的今日基线，纯函数，不碰任何外部状态。
 *
 * 上游 turnCredits 活在 workbuddy 插件进程内存里，DSH 一重启就从 0 重来，所以「今日」
 * 不能只用 total − todayStart：那样每次重启都会把当天已经花掉的那一段抹掉。判断
 * 「换过进程」靠 `proc`（见 hostProcId，随状态落盘），不靠猜累计有没有回落——回落也
 * 可能只是一次读数抖动，那样会凭空吞掉一截今日。
 *
 * 规则：
 *   1. 跨日 → 基线归到当前累计、committed 清零（累计在进程内连续，换日只因过零点）。
 *   2. 换了 Host 进程 → 上游累加器随进程归零，把上一个进程当天计过的
 *      total − todayStart 并入 committed，基线取 0。旧状态文件没有 `proc` 时分不清
 *      「重启」与「重挂载」，退一步按累计有没有回落猜（见下面的注释）。
 *   3. 同进程、累计回落 → 只是读数抖动或换账号，保守重设基线，不并入今日。
 *
 * 返回 { day, todayStart, committed, seen, proc }，seen 是本次读数，用于下次判回落。
 */
export function creditsRollOf(live, saved, now) {
  if (!live || !Number.isFinite(live.total)) return null;
  const day = beijingParts(now).day;
  const total = live.total;
  const proc = str(live.proc, '');
  const account = str(live.account, '');
  const committed = Number.isFinite(live.committed) ? live.committed : 0;
  const next = {
    day,
    todayStart: Number.isFinite(live.todayStart) ? live.todayStart : null,
    committed,
    seen: total,
    proc,
    account,
  };
  // 1. 跨日：今日归零，committed 与回落基准一起清空。
  if (live.day !== day) {
    next.todayStart = total;
    next.committed = 0;
    return next;
  }
  // 1.5 换了上游账号：换账号和换进程都会让 total 从 0 重来，但两者的今日口径完全不同。
  //     上一个账号当天计过的那一段**不属于**这个账号，绝不能并进 committed
  //     （踩过：从 cn 切到国际版后，新账号的今日顶着旧账号的 516.59）。
  //     所以换账号一律清空今日：基线归到当前累计、committed 归零。
  //     只在两边都认得账号 id 时判定；旧状态文件没有 account 字段，退回按 proc 走。
  const savedAccount = saved ? str(saved.account, '') : '';
  if (saved && account && savedAccount && account !== savedAccount) {
    next.todayStart = total;
    next.committed = 0;
    return next;
  }
  // 2. 换了一个 Host 进程：上游累加器就活在 Host 进程里（workbuddy 是 Host 插件），所以
  //    换了进程必然意味着它从 0 重来了——此时把上一个进程当天计过的那一段并入
  //    committed，基线归零。
  //    旧状态文件没有 `proc`（升级上来的第一次加载）分不清是「重启」还是「只是重挂载」：
  //    按累计有没有回落猜——回落说明上游重来了；没回落就当作同一进程沿用基线，因为把
  //    已经计过的一段再加一遍会让今日翻倍，比少算更糟。
  const sameProc = Boolean(saved) && sameHostProc(saved.proc, proc);
  if (saved && !sameProc) {
    const prevTotal = num(saved.total, null);
    const prevStart = num(saved.todayStart, null);
    const legacy = !str(saved.proc, '');
    const restarted = !legacy || (Number.isFinite(prevTotal) && total < prevTotal);
    if (restarted) {
      if (saved.day === day) {
        const segment = Number.isFinite(prevTotal)
          ? prevTotal - (Number.isFinite(prevStart) ? prevStart : 0)
          : 0;
        if (segment > 0) next.committed = committed + segment;
      }
      next.todayStart = 0;
    } else if (Number.isFinite(prevStart)) {
      next.todayStart = prevStart;
    } else if (!Number.isFinite(next.todayStart)) {
      next.todayStart = total;
    }
    return next;
  }
  // 2.5 同一账号、同一进程标识，但累计比上次读到的**少了**：上游累加器确实被重置了
  //     （workbuddy 插件重载、Host 内部重启但 pid 没变、或上游进程池换了个实例）。
  //     这与「读数抖动」的区别在于幅度：真正的抖动只有毫秒级的微小回落，而重置会
  //     直接掉到 0 附近再重新爬。2026-12-08 踩过：17:10 那次重启后 committed 没被
  //     接上，今日从一百多掉成 0.57，页脚出现「本轮 31.94 · 今日 0.57」——本轮比今日还大。
  //     所以只要当天已计过一段、而这次读数明显低于上次，就把上一段并进 committed。
  if (saved && saved.day === day && Number.isFinite(saved.total) && Number.isFinite(saved.seen)) {
    const prevStart = Number.isFinite(saved.todayStart) ? saved.todayStart : 0;
    const accounted = Number.isFinite(saved.today) ? saved.today : null;
    const regressed = total < saved.seen && saved.seen - total > Math.max(1, saved.seen * 0.05);
    if (regressed) {
      // 优先用「上次落盘的今日」当下界：它已经包含了更早进程累计的部分，
      // 用它做 committed 不会丢，也不会重复计。
      const segment = Number.isFinite(accounted) ? accounted : saved.seen - prevStart;
      if (segment > 0) next.committed = Math.max(committed, segment);
      next.todayStart = total;
      return next;
    }
  }
  // 3. 同进程的第一次读数（重挂载：累计没断，沿用落盘基线）。
  if (!Number.isFinite(live.seen)) {
    if (!Number.isFinite(next.todayStart)) next.todayStart = total;
    return next;
  }
  // 4. 同进程但累计回落：读数抖动或换账号，保守重设基线，可疑的一段不并入今日。
  if (total < live.seen) {
    next.todayStart = total;
    return next;
  }
  if (!Number.isFinite(next.todayStart)) next.todayStart = total;
  return next;
}

function loadState() {
  const state = emptyState();
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      state.seq = num(raw.seq, 0);
      if (raw.last && typeof raw.last === 'object' && Number.isFinite(raw.last.amount)) {
        state.last = {
          sessionId: str(raw.last.sessionId, ''),
          turn: num(raw.last.turn, null),
          amount: raw.last.amount,
          tokens: num(raw.last.tokens, null),
          model: str(raw.last.model, null),
          provider: str(raw.last.provider, null),
          ts: num(raw.last.ts, null),
          creditsTurn: num(raw.last.creditsTurn, null),
          creditsVer: num(raw.last.creditsVer, 0),
          // 残段标记要一起读回来（三态，缺字段按 null=未核实）：
          // 重启后若 state.last 恰好是残段，recordFor 会把它当这一行的记录返回，
          // 靠这个标记才能继续触发出「抬成全量」。
          partial: truthOfPartial(raw.last.partial),
        };
        // Records written by an older cost computation may under-report a
        // compacted turn; mark them unverified so the next row query re-scans.
        if (num(raw.last.costVer, 0) !== COST_VER) state.last.partial = null;
      }
      state.todayDay = str(raw.todayDay, '');
      state.todayAmount = num(raw.todayAmount, 0);
      // 每轮结算的落盘历史：没有它，重启/重挂载之后所有旧行只能留白（「本轮 —」）。
      if (Array.isArray(raw.history)) {
        for (const rec of raw.history) {
          const parsed = historyRecordOf(rec);
          if (parsed) {
            // Same migration for persisted history: an old costVer means the
            // amount may predate compaction accounting, so let backfill raise it.
            if (parsed.costVer !== COST_VER) parsed.partial = null;
            state.history.push(parsed);
          }
        }
      }
      if (raw.credits && typeof raw.credits === 'object') {
        state.credits = creditsSlotOf(raw.credits);
      }
      // 新版按 region 分开存；老状态文件没有这一块，由 apply 回落到 raw.credits（见 savedByRegion）。
      if (raw.creditsByRegion && typeof raw.creditsByRegion === 'object') {
        const byRegion = {};
        for (const [region, slot] of Object.entries(raw.creditsByRegion)) {
          if (slot && typeof slot === 'object') byRegion[region] = creditsSlotOf(slot);
        }
        state.creditsByRegion = byRegion;
      }
    }
  } catch {
    // No state yet, or an unreadable file: start clean without failing the plugin.
  }
  return state;
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state), 'utf8');
  } catch {
    // Persistence is best effort; the live in-memory value stays authoritative.
  }
}

/**
 * 落盘的一条积分状态归一成内存形状。
 *
 * 落盘里可能混着不同版本写的槽：老版本没有 `turns` / `zeroCredit`（当时只轮询 cn），
 * 缺字段一律按「未确认」处理，不能猜成 false 之外的东西。
 */
function creditsSlotOf(raw) {
  return {
    turn: num(raw.turn, null),
    // 诊断用：最近一次读到的上游累计（进程级，重启归零）。
    total: num(raw.total, null),
    baseline: num(raw.baseline, null),
    day: str(raw.day, ''),
    todayStart: num(raw.todayStart, null),
    // 今日在「已结束的上游进程」里计过的部分，跨重启累加。
    committed: num(raw.committed, 0),
    seen: num(raw.seen, null),
    // 上游「报过数的轮数」与本区是否确认免费（见 pollRegion）。
    turns: num(raw.turns, null),
    unknownTurns: num(raw.unknownTurns, null),
    zeroCredit: raw.zeroCredit === true,
    // 「免费」这个结论是哪一天、哪个账号得出的；重启后靠它校验能不能沿用（见 creditsSlot）。
    zeroCreditDay: str(raw.zeroCreditDay, ''),
    zeroCreditAccount: str(raw.zeroCreditAccount, ''),
    // 写这条状态时的 Host 进程标识（见 hostProcId），用来判断累计是否换了进程。
    proc: str(raw.proc, ''),
    // 上游账号 id：换账号与换进程一样会让累计归零，必须分开记（见 creditsRollOf）。
    account: str(raw.account, ''),
    today: num(raw.today, null),
  };
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  const state = loadState();
  /** sessionId -> in-progress Turn aggregate */
  const aggs = new Map();
  /**
   * compactionId -> turn for the compaction currently in flight.
   *
   * `compaction/summary` carries no turn of its own; it is paired with the
   * preceding `compaction/start`, which does. Without the pairing the summarizer
   * call cannot be attributed (and was dropped entirely before v0.2.10).
   */
  const compactionTurns = new Map();
  /**
   * 见过 `turn/start` 的轮次（key = `${sessionId}#${turn}`）。
   *
   * 用它把「全程都在场，记的是全量」与「中途才挂载，记的是残段」分开：
   * 插件中途挂载时订阅不到该轮的早先步数，定格出来的金额只是尾巴（turn 68：0.0168 vs 全量 1.4368）。
   * 没进这个集合的轮次一律标 `partial`，回填据此去日志抬成全量（见 finalizeTurn / raisedRecordOf）。
   */
  const starts = new Set();
  /** Subagent sessions: their Turns are real spend but must never drive the visible footer. */
  const subagentSessions = new Set();
  /**
   * WorkBuddy 积分。`turnCredits` 是上游按「实际扣费」给出的累计值（倍率已由上游乘好），
   * 只存在于本机 Host 进程内存里：重启即归零、按 region 而不是按 session 统计，
   * 子代理的消耗也记在同一个累加器里。所以「本轮」只能在 turn/end 时取两次读数的差。
   */
  const proc = hostProcId();
  // 老版本（0.2.1 及以前）写盘的记录里 creditsTurn 是在「跨进程基线」上算出来的，可能是
  // 荒谬值（踩过：重启后某行显示「本轮 70.41」）。本版本起每条记录都带 CREDITS_VER 标记，
  // 带标记的是「定格当时本进程内测到的真实差值」，换进程也不会让它失效，必须保留——
  // 否则重启后每一行都变成「本轮 —」，把已经算出来的数丢掉。
  if (state.last && !hasCreditsVer(state.last)) state.last.creditsTurn = null;

  /** provider 字符串 → 上游 region。只有 `workbuddy-global` 走国际版，其余都算国内版。 */
  function regionOfProvider(provider) {
    return /global/i.test(String(provider || '')) ? 'global' : 'cn';
  }

  /**
   * 一个 region 的积分状态。**每个区各一份**，互不影响。
   *
   * 为什么必须分开：上游 `turnCredits` 本来就是按 region 分开的累加器，而且两个区的账号
   * 完全不同（国内版「洋」、国际版「qcy-good」）。共用一份状态时踩过两次：
   *  1. 只轮询 cn，走 global 的轮次拿 cn 的累计取差值 → 恒为 0；
   *  2. 换区被当成「换账号」，把上一个区当天已经计过的 committed 清成 0
   *     （2026-12-08：国内版当天 516.59 积分就是这么丢的）。
   */
  function creditsSlot(saved) {
    /**
     * 基线只在**同一个 Host 进程**里才有意义：它记的是「本进程的累计读到过多少」。
     * 换进程后上游累计从 0 重来，把旧进程的基线搬过来只会算出负数或一个跨进程的大数
     * （踩过：页脚显示「本轮 70.41」这种荒谬值）。所以只在落盘的 `proc` 与本进程一致时恢复。
     */
    const sameProc = Boolean(saved) && sameHostProc(saved.proc, proc);
    /**
     * 重启后能不能沿用「本区免费」这个结论。
     *
     * 必须同一天 + 同一账号：昨天的结论、或换了账号的结论都可能已经不成立，
     * 沿用就会把付费区说成免费。任一条不满足就重新判定（见 pollRegion）。
     */
    const restoredFree =
      Boolean(saved && saved.zeroCredit) &&
      str(saved.zeroCreditDay, '') === beijingParts(Date.now()).day &&
      (!saved.zeroCreditAccount || !saved.account || saved.zeroCreditAccount === saved.account);
    return {
      available: false,
      total: null,
      /**
       * 旧版的「每区一条标量基线」字段。
       *
       * 按轮次存基线（轮次台账）之后它**不再参与任何计算**，只为兼容旧状态文件
       * 和旧测试保留读写位置。真正决定本轮差值的是 轮次台账 里那条按 session#turn
       * 索引的记录——标量基线会被并发会话的 turn/start 覆盖，那正是 81% 轮次报 null 的根因。
       */
      baseline: sameProc && Number.isFinite(saved.baseline) ? saved.baseline : null,
      baselineTurns: sameProc && Number.isFinite(saved.baselineTurns) ? saved.baselineTurns : null,
      baselineTurn: sameProc && Number.isFinite(saved.baselineTurn) ? saved.baselineTurn : null,
      rebased: false,
      turn: sameProc ? saved.turn : null,
      last: null,
      // 「今日积分」的当日基线：北京时间自然日内第一次读到的上游累计，落盘保留。
      day: saved ? saved.day : '',
      todayStart: saved && Number.isFinite(saved.todayStart) ? saved.todayStart : null,
      /**
       * 上游累计在本日「已经结束的进程」里计过的总数。
       *
       * 上游 turnCredits 只活在 workbuddy 进程内存里，重启归零。重启后 total 从 0 爬升，
       * 若仍用 total − todayStart 当今日，今日就被砍成重启后的那一小截。所以每次发现
       * 换了进程，就把上一个进程当天的 total − todayStart 累进这里，
       * 今日 = committed + (total − todayStart)。
       */
      committed: saved && Number.isFinite(saved.committed) ? saved.committed : 0,
      /** 上一次读到的上游累计，只用来判断「这次是不是回落了」。 */
      seen: saved && Number.isFinite(saved.seen) ? saved.seen : null,
      /** 上游报过数的轮数；与 total===0 一起用于判定「本区免费」（见 pollRegion）。 */
      turns: saved && Number.isFinite(saved.turns) ? saved.turns : null,
      /** 上游「没报数」的轮数。>0 时不能断定本区免费（见 pollRegion）。 */
      unknownTurns: saved && Number.isFinite(saved.unknownTurns) ? saved.unknownTurns : null,
      /**
       * 本区确认免费（上游明确回了 0 积分），这一区的轮次不该再折算成人民币。
       *
       * 恢复时必须同时满足「同一天 + 同一账号」：`turns`/`total` 随 Host 重启归零，
       * 重启后无法重新证明「免费」，只能信上一次的结论。但昨天的结论、或换了账号的
       * 结论都不能信——那会把一个付费区说成免费。
       */
      zeroCredit: restoredFree,
      /** 记下「免费」这个结论是哪一天、哪个账号得出的，用于重启后校验。 */
      zeroCreditDay: saved ? str(saved.zeroCreditDay, '') : '',
      zeroCreditAccount: saved ? str(saved.zeroCreditAccount, '') : '',
      /** 本 Host 进程的标识；与落盘的值不同即判定上游累加器换了进程。 */
      proc,
      /** 上游账号 id（usage 接口的 `accountId`），只用来判断同一个区内是不是换了账号。 */
      account: saved ? str(saved.account, '') : '',
      error: '',
    };
  }

  /**
   * 落盘的积分状态：新版按 region 分开存（`state.creditsByRegion`），
   * 老版本只有一个 `state.credits`（那时只轮询 cn，所以它就是 cn 的那一份）。
   */
  const savedByRegion = {};
  for (const region of CREDITS_REGIONS) {
    savedByRegion[region] =
      state.creditsByRegion && state.creditsByRegion[region]
        ? state.creditsByRegion[region]
        : region === WORKBUDDY_REGION
          ? state.credits
          : null;
  }
  const creditsByRegion = {};
  for (const region of CREDITS_REGIONS) creditsByRegion[region] = creditsSlot(savedByRegion[region]);
  /** 兼容旧代码路径的默认区视图（诊断字段用）。 */
  const credits = creditsByRegion[WORKBUDDY_REGION];
  let creditsOrigin = '';
  /** 上次把积分状态写盘的时间，用来限制定时落盘的频率。 */
  let lastCreditsPersist = 0;
  const log = (...args) => {
    if (cfg.debug) console.log('[dsh-cost-footer]', ...args);
  };

  function isWorkBuddy(provider) {
    return /workbuddy/i.test(String(provider || ''));
  }

  /**
   * 读一个 region 的上游累计。**只写该 region 自己的槽**，绝不碰另一个区。
   *
   * `detail=fast` 只返回本地累加器，不带余额块，也不查远端账户，适合每秒轮询。
   */
  async function pollRegion(region) {
    const slot = creditsByRegion[region];
    if (!slot || !creditsOrigin) return;
    try {
      const url = creditsOrigin + WORKBUDDY_USAGE_PATH + `?region=${region}&detail=fast`;
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        slot.available = false;
        slot.error = 'http ' + response.status;
        return;
      }
      const data = await response.json();
      const tc = data && data.turnCredits;
      if (data && data.status === 'signed-in' && tc && Number.isFinite(tc.total)) {
        slot.available = true;
        slot.total = tc.total;
        slot.last = num(tc.last, null);
        /**
         * 上游「已作答并报了数」的轮数，以及由此推出的「本区是否免费」。
         *
         * 国际版实测：`turns=418, unknownTurns=0, total=0`，账户余额 45 分钟纹丝不动——
         * 上游对每一轮都明确回了 0 积分（`creditMultiplier: 0` 的免费模型）。
         * 这是「真的没扣」，不是「没测到」，两者必须分开，否则页脚会给免费轮次
         * 编出一个人民币金额（踩过：global 行显示「本轮 ¥1.93 · 今日 ¥4.38」）。
         */
        slot.turns = num(tc.turns, null);
        /**
         * 本区确认免费，必须同时满足三条：
         *  1. `total === 0`：累计一分没扣；
         *  2. `turns > 0`：确实有轮次被作答过（否则只是「还没开始用」）；
         *  3. `unknownTurns === 0`：上游对**每一轮**都报了数，没有「没说」的那种。
         *
         * 第 3 条是关键：`turns` 只数「报了数的轮次」，如果上游沉默过，
         * `total=0` 可能只是「那一批没测到」。少了这条就会把付费区误判成免费，
         * 于是真扣了钱的行反而显示「免费」——比显示错金额更严重。
         */
        const unknownTurns = num(tc.unknownTurns, null);
        slot.unknownTurns = unknownTurns;
        // 记下是哪个账号：同一区内换账号后累计同样归零，今日口径必须跟着清（见 creditsRollOf）。
        const account = str(data.accountId, '');
        if (account) slot.account = account;
        /**
         * 判定「本区免费」，并且**跨重启粘住**（规则见 freeDecisionOf）。
         */
        const decision = freeDecisionOf({
          total: tc.total,
          turns: slot.turns,
          unknownTurns,
          account: slot.account,
          currentFree: slot.zeroCredit,
          currentDay: slot.zeroCreditDay,
          currentAccount: slot.zeroCreditAccount,
          day: beijingParts(Date.now()).day,
        });
        slot.zeroCredit = decision.free;
        slot.zeroCreditDay = decision.day;
        slot.zeroCreditAccount = decision.account;
        slot.error = '';
        // 每次读到新累计都维护「今日」基线；跨日或上游回落时立刻落盘。
        if (rollCreditsDay(region)) {
          persistCredits();
          log('credits day baseline', region, slot.day, slot.todayStart);
        } else if (Date.now() - lastCreditsPersist >= CREDITS_PERSIST_MS) {
          // 定时刷新落盘的「今日」：Host 重启后第一拍还没读到上游时先顶上这个数。
          persistCredits();
        }
      } else {
        // 未登录 / 没有 turnCredits：静默退回人民币模式，不报错。
        slot.available = false;
        slot.error = 'not signed in';
      }
    } catch (error) {
      slot.available = false;
      slot.error = String((error && error.message) || error);
    }
  }

  /** 并发读所有区。两个区互不影响：一个区失败不会让另一个区的读数丢失。 */
  async function pollCredits() {
    if (!creditsOrigin) return;
    await Promise.all(CREDITS_REGIONS.map((region) => pollRegion(region)));
  }

  /**
   * turn/end 时先补读一次再定格，避免每秒轮询的相位差漏掉最后一小步。
   * 差值写回**这一轮自己的记录**（而不是一个全局数），否则不同 provider 的行会共用同一个数。
   *
   * 取哪个区由 `record.provider` 决定（见 regionOfProvider）：拿 cn 的累计去算 global 轮次的
   * 差值，结构性恒为 0——这正是 2026-12-08 页脚每一行国际版都显示「本轮 0」的原因。
   */
  /**
   * 每个区一条串行队列。
   *
   * `rebaseCredits`（turn/start 重设基线）与 `freezeCredits`（turn/end 取差值）都是
   * fire-and-forget 的 async，而两者都要「读 `slot.total` → 改 `slot.baseline`」。
   * 并发时踩过两种错，都表现为页脚退回人民币（用户 m12174）：
   *  - 定格那一拍恰逢下一轮重设基线 → 差值算成 0（turn 92 显示「本轮 0.00 积分」）；
   *  - 基线被设成比读数更大的值 → 差值为负 → 记成 null（turn 89–91、93 显示「—」）。
   *
   * 队列保证同一区的「重设基线」与「取差值」不交错；跨区仍然并行（两个区互不相干）。
   */
  const regionQueue = new Map();
  function serializeRegion(region, task) {
    const prev = regionQueue.get(region) || Promise.resolve();
    const next = prev.then(task, task).catch((error) => {
      log('credits queue error', region, String((error && error.message) || error));
      return null;
    });
    regionQueue.set(region, next);
    return next;
  }

  /**
   * 轮次台账的实例。实现见文件末尾的 `createTurnLedger`。
   *
   * 为什么实现放在模块顶层而不是这个闭包里：闭包里的函数**无法从外部测到**。
   * 曾经因此吃过亏——闭包里一段孤立注释把三个函数整块注释掉，`node --check` 和
   * selftest 全绿（它们只碰模块顶层的东西），而 `probe-alloc.mjs` 复刻了一份算法自测，
   * 于是"复刻对了"被当成"真实代码对了"。放进工厂后，探针直接测这份实现。
   */
  const ledger = createTurnLedger({ limit: 64 });
  const turnKeyOf = (sessionId, turn) => ledger.keyOf(sessionId, turn);

  async function freezeCredits(record) {
    const region = regionOfProvider(record && record.provider);
    const slot = creditsByRegion[region];
    if (!slot) return;
    /**
     * 定格：读上游，算出「本轮消耗」。
     *
     * 核心事实（决定了整个算法）：上游 `turnCredits` 是**一个区一份的全局累加器**，
     * 只有 `total / turns / unknownTurns / last`，**没有任何「这笔钱属于哪一轮」的信息**。
     * 所以「本轮消耗」只能由插件自己从累计差里切出来。
     *
     * 为什么基线必须**按轮次**存（见 turnState），而不是每区一份标量：
     * 标量基线会被并发会话的 turn/start 覆盖——A 轮跑到一半，B 轮开始，基线被抬到 B 的起点，
     * A 定格时 `total − 基线` 变成负数，只能报 null。实测 112 个 WorkBuddy 轮次里
     * 91 个是 null，且「前后 3 分钟内有别的会话」的轮次失败率 93%、没有并发的只有 24%。
     * 按轮次存基线后，别人的 turn/start 不再动我的基线。
     *
     * 但差值里仍混着并发会话的花费，所以再用 **token 占比**分摊一次（见 ledger.estimate）：
     * 窗口重叠的其它轮次按各自 token 分走相应比例。没有并发时比例是 1，结果就是精确差值。
     */
    let lastSeen = null;
    const measure = async () => {
      await pollRegion(region);
      if (!slot.available || !Number.isFinite(slot.total)) {
        return { value: null, readable: false };
      }
      if (Number.isFinite(slot.last)) lastSeen = slot.last;
      return {
        value: ledger.estimate(record && record.sessionId, record && record.turn, region, slot.total),
        readable: true,
      };
    };
    const first = await serializeRegion(region, measure);
    let frozen = first.value;
    /**
     * 什么时候值得再读一次：
     *  - 读不到 → 这一拍可能是网络抖动，重试可能就通了；
     *  - 拿到 0 或 null 且本区未确认免费 → 上游计价比 `turn/end` 晚（秒级），
     *    重试几次通常就涨上来了（踩过 turn 92）。本区确认免费时那个 0 是实测结论，不必等。
     */
    const samples = [frozen];
    if (!first.readable || frozen === null || (frozen === 0 && !slot.zeroCredit)) {
      for (let attempt = 1; attempt <= CREDITS_RETRY_ATTEMPTS; attempt += 1) {
        const retry = await serializeRegion(region, async () => {
          await new Promise((resolve) => setTimeout(resolve, CREDITS_RETRY_MS * attempt));
          return measure();
        });
        if (!retry || !retry.readable) continue;
        samples.push(retry.value);
        if (retry.value !== null && retry.value > 0) break;
        if (slot.zeroCredit) break;
      }
    }
    // 统一收敛：正数优先；全是 0 且未确认免费则留 null（页脚留白，不谎报 0）。
    frozen = settleCredits(samples, slot.zeroCredit);
    /**
     * 差值不可用（并发把基线弄丢、插件中途挂载）时，退到上游自报的 `last`。
     *
     * `last` 是上游对**最近一次请求**实际扣掉的积分，不需要基线，所以总有真数。
     * 一轮多次请求时它只反映最后一次（偏小），但用户要的是「有数据就显示、尽可能准」，
     * 这比留白有用。它是实测值，不是折算，所以照原样显示、不加近似标记。
     */
    if (frozen === null && !slot.zeroCredit) {
      const fallback = turnCreditsOf({ delta: null, last: lastSeen, zeroCredit: slot.zeroCredit });
      if (fallback.value !== null) {
        frozen = fallback.value;
        log('credits fallback to upstream last', region, frozen);
      }
    }
    // 落盘/调试用的「本区最近一轮积分」镜像，和 record 上的那个保持一致。
    slot.turn = frozen;
    /**
     * 结算记账：**只在这里做一次**，且必须在 `frozen` 定稿之后。
     *
     * 上面的 `measure` 会在重试循环里跑多次，所以估算必须是只读的（见 ledger.estimate）。
     * 记账放在循环外，保证「A 认领的份额记到 B 的 credit 上」不会因为重试而叠加。
     * 用 `slot.total` 而不是 `measure` 里那次读到的值：重试时可能又刷新过一轮。
     */
    if (Number.isFinite(slot.total)) {
      ledger.commit(record && record.sessionId, record && record.turn, region, slot.total, frozen);
    }
    /**
     * 定格完成后把这一轮从分摊表里摘掉。
     *
     * 不摘的话，**已经结束**的轮次会一直挂在台账里，被后续每一轮当成「并发会话」
     * 参与分母，把之后所有轮次的份额都按比例压低——跑得越久错得越多。
     * 只在定格后摘（不是 turn/end 一进来就摘），因为定格的重试期间还要用它做分摊。
     */
    ledger.drop(record && record.sessionId, record && record.turn, region);
    if (record && isWorkBuddy(record.provider)) {
      record.creditsTurn = frozen;
      record.creditsVer = CREDITS_VER;
      record.creditsRegion = region;
      // 主会话的最后一轮要能立刻在页脚上看到正确数，不用等下一轮覆盖。
      if (state.last && state.last.sessionId === record.sessionId && state.last.turn === record.turn) {
        state.last.creditsTurn = record.creditsTurn;
        state.last.creditsVer = record.creditsVer;
        state.last.creditsRegion = record.creditsRegion;
      }
      // rememberRecord 在 freezeCredits 之前就拍了快照（那时本轮积分还没测出来），
      // 这里必须重拍一次，否则落盘的历史里这一轮的 creditsTurn 永远是 null。
      state.history = historySnapshot();
    }
    persistCredits();
    log('credits frozen', region, frozen, slot.total);
  }

  /**
   * 每一轮开头（turn/start）记下**这一轮自己**的基线，turn/end 时取差值。
   *
   * 必须取在 turn/start——第一条 assistant/message 到达时第一步的积分已经花掉了
   * （交接文档 §9 第 3 条踩过这个坑）。
   * 子代理会话共用同一个上游累计，跳过，否则会把主轮次已花的积分从差值里抹掉。
   *
   * turn/start 时还不知道这一轮会用哪个 provider（provider 来自 assistant/message 的
   * `source.provider`），所以**两个区都记一条**：定格时只会读本轮所属区的那一份。
   *
   * 关键：写进 `轮次台账` 而不是 `slot.baseline` 标量。并发会话各记各的，
   * 后开始的会话不会再把先开始那一轮的基线抬高（那正是 81% 轮次报 null 的原因）。
   */
  async function rebaseCredits(sessionId, turn) {
    const key = turnKeyOf(sessionId, turn);
    if (!key) return;
    await pollCredits();
    // 走同一条按区队列：记基线要读到尽可能新的 `total`，与该区的定格互斥。
    await Promise.all(
      CREDITS_REGIONS.map((region) =>
        serializeRegion(region, async () => {
          const slot = creditsByRegion[region];
          if (!slot.available || !Number.isFinite(slot.total)) return;
          ledger.setBaseline(region, key, slot.total, 0);
        }),
      ),
    );
    log(
      'credits baseline',
      key,
      CREDITS_REGIONS.map((r) => r + '=' + creditsByRegion[r].total).join(' '),
    );
  }

  /** 把积分相关的内存状态写回 state 并落盘（今日基线由 rollCreditsDay 维护）。 */
  function persistCredits() {
    lastCreditsPersist = Date.now();
    const byRegion = {};
    for (const region of CREDITS_REGIONS) {
      const slot = creditsByRegion[region];
      byRegion[region] = {
        turn: slot.turn,
        total: slot.total,
        baseline: slot.baseline,
        // 与 baseline 配对的「上游已计价轮数」，重启后失效（同 baseline 一样只在本进程内有效）。
        baselineTurns: slot.baselineTurns,
        // 这条基线属于哪一轮：重挂载后靠它确认基线仍然适用于当前轮（见 baselineTurn 与 turnCreditsOf）。
        baselineTurn: slot.baselineTurn,
        day: slot.day,
        todayStart: slot.todayStart,
        committed: slot.committed,
        seen: slot.seen,
        proc: slot.proc,
        account: slot.account,
        turns: slot.turns,
        unknownTurns: slot.unknownTurns,
        zeroCredit: slot.zeroCredit,
        zeroCreditDay: slot.zeroCreditDay,
        zeroCreditAccount: slot.zeroCreditAccount,
        today: creditsTodayOf(slot, savedByRegion[region], Date.now()),
      };
    }
    state.creditsByRegion = byRegion;
    // 老字段继续写 cn 的那一份：回滚到旧版本时还能读到合理值。
    state.credits = byRegion[WORKBUDDY_REGION];
    saveState(state);
  }

  /**
   * 「今日积分」= 当前上游累计 − 北京时间当日第一次读到的累计。
   * 与人民币的「今日」同口径（自然日、跨重启保留、含子代理）。
   * 上游累计回落（重启或换账号）说明基数变了，重置当日基线，否则会算出负数。
   *
   * 按区各滚各的：两个区的累加器互不相干，混着滚会把一个区的回落当成另一个区的回落。
   */
  function rollCreditsDay(region) {
    const slot = creditsByRegion[region];
    if (!slot || !slot.available || !Number.isFinite(slot.total)) return false;
    const saved = savedByRegion[region];
    const before = slot.day + '|' + slot.todayStart + '|' + slot.committed;
    const next = creditsRollOf(slot, saved, Date.now());
    if (!next) return false;
    slot.day = next.day;
    slot.todayStart = next.todayStart;
    slot.committed = next.committed;
    slot.seen = next.seen;
    // 滚动结果就是新的「落盘基准」，同一次滚动内不能反复拿旧 saved 去比。
    savedByRegion[region] = {
      day: slot.day,
      todayStart: slot.todayStart,
      committed: slot.committed,
      seen: slot.seen,
      proc: slot.proc,
      account: slot.account,
      today: saved && Number.isFinite(saved.today) ? saved.today : null,
    };
    return before !== slot.day + '|' + slot.todayStart + '|' + slot.committed;
  }

  /** 某个区的「今日积分」；不传区就用默认区（cn）。 */
  function creditsToday(region) {
    const key = region || WORKBUDDY_REGION;
    return creditsTodayOf(creditsByRegion[key], savedByRegion[key], Date.now());
  }

  function addToday(amount, ts) {
    const next = todayAfter(state, amount, ts);
    state.todayDay = next.todayDay;
    state.todayAmount = next.todayAmount;
  }

  /** 当前所有结算记录（history + state.last，按 session+turn 去重）。 */
  function allRecords() {
    const records = [];
    const seenKeys = new Set();
    for (const turns of history.values()) {
      for (const rec of turns.values()) {
        // 按 session+turn 去重：state.last 常常就是 history 里的同一条记录，
        // 直接拼进去会把刚结束的那一轮算两遍。
        const key = rec.sessionId + '#' + rec.turn;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        records.push(rec);
      }
    }
    // state.last 可能还没进 history（子代理轮次刻意不写 history），补进去；
    // 已在 history 里的由上面的去重挡住。
    if (state.last) {
      const key = state.last.sessionId + '#' + state.last.turn;
      if (!seenKeys.has(key)) records.push(state.last);
    }
    return records;
  }

  /**
   * 今日人民币：从内存 history 派生求和，而不是读 `state.todayAmount`。
   *
   * `state.todayAmount` 仍然照写（addToday 保留）：老版本状态文件里有这个字段，
   * 留着才不会在回滚版本时读到一个空值；但它已经不是展示口径了。
   *
   * 必须按渠道分开：2026-12-08 页脚在原生 DeepSeek 的行上显示「今日 ¥20.30」，
   * 而其中 ¥17.91 是 workbuddy 的、¥2.20 是 workbuddy-global 的，原生只有 ¥0.19。
   * 一行一个口径，把别的渠道的钱加进来就是编数。
   */
  function currentTodayAmount(provider) {
    return todayFromHistory(allRecords(), Date.now(), provider);
  }

  /**
   * 今日积分：当天各轮定格 `creditsTurn` 之和（按渠道）。
   *
   * 回退顺序：history 求和 → 上游累计口径（creditsTodayOf）。
   * 后者在「插件还没定格过任何一轮」时仍能给出一个数（比如刚启动、重启后的第一轮），
   * 但它只反映当前上游进程，重启后会缩水——所以只当兜底，不当主口径。
   */
  /**
   * 今日积分：**取两个口径里较大的那个**。
   *
   * 两个口径量的是同一件事（本区今天扣了多少积分），但各自都只是下界：
   *  - history 求和：只算「定格时测到了差值」的轮次。插件中途挂载、或某轮没读到
   *    新鲜读数，那轮就是 null，直接被跳过（实测 2026-12-08 国内版当天只定格到
   *    4 轮共 119.41，而上游累计已到 516.59）。
   *  - 上游累计（committed + total − todayStart）：反映上游自己的计数，最完整；
   *    但它依赖「换进程时把上一段并入 committed」，这一步出过一次错就会整段丢失
   *    （踩过：proc 抖动被误判成重启，516.59 直接被清成 0）。
   *
   * 既然两者都是下界，取大的就是更完整的那个估计；又因为它们是同一个量的两种测法，
   * 取 max 不会像「相加」那样把同一笔算两遍。
   */
  function currentTodayCredits(provider) {
    const fromHistory = creditsTodayFromHistory(allRecords(), Date.now(), provider);
    const fromUpstream = creditsToday(regionOfProvider(provider));
    if (fromHistory === null) return fromUpstream;
    if (fromUpstream === null) return fromHistory;
    return Math.max(fromHistory, fromUpstream);
  }

  /**
   * 按 session 保存每一轮的结算记录：sessionId -> Map<turn, record>。
   * 客户端给可见会话里的每一行页脚都要「这一行自己的」记录，所以必须留历史而不只是最后一轮。
   * 同时镜像到 `state.history` 并落盘（见 loadState）：重启/重挂载后老轮次仍能查回来，
   * 否则整屏旧行只能显示「本轮 —」。
   */
  const history = new Map();
  for (const rec of state.history) {
    let turns = history.get(rec.sessionId);
    if (!turns) {
      turns = new Map();
      history.set(rec.sessionId, turns);
    }
    turns.set(rec.turn, rec);
  }

  /** 把内存历史压成落盘用的数组（每会话只保留最近 HISTORY_TURNS 轮，最多 HISTORY_SESSIONS 个会话）。 */
  function historySnapshot() {
    const out = [];
    for (const turns of history.values()) {
      for (const rec of turns.values()) {
        out.push({
          sessionId: rec.sessionId,
          turn: rec.turn,
          amount: rec.amount,
          tokens: rec.tokens,
          model: rec.model,
          provider: rec.provider,
          ts: rec.ts,
          reason: rec.reason === undefined ? null : rec.reason,
          creditsTurn: Number.isFinite(rec.creditsTurn) ? rec.creditsTurn : null,
          creditsVer: num(rec.creditsVer, 0),
          // Persist the cost-computation version: without it every restart would
          // mark this record unverified again and re-scan the whole log.
          costVer: num(rec.costVer, 0),
          byDay: rec.byDay && typeof rec.byDay === 'object' ? rec.byDay : {},
          // 三态落盘：true/false 定型，null（未核实）也要原样写回，
          // 否则「老记录待核实」这条线索一样在重启后丢失。
          partial: truthOfPartial(rec.partial),
        });
      }
    }
    // 上限：避免状态文件无界增长（按时间取最近的）。
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out.slice(0, HISTORY_TURNS * 4);
  }

  function rememberRecord(record) {
    let turns = history.get(record.sessionId);
    if (!turns) {
      turns = new Map();
      history.set(record.sessionId, turns);
    }
    turns.set(record.turn, record);
    if (turns.size > HISTORY_TURNS) turns.delete(turns.keys().next().value);
    // 淘汰最久没更新的 session，防止长跑进程无限增长。
    while (history.size > HISTORY_SESSIONS) {
      const oldest = history.keys().next().value;
      if (oldest === undefined) break;
      history.delete(oldest);
    }
    state.history = historySnapshot();
  }

  function recordFor(sessionId, turn) {
    if (!sessionId || turn === null) return null;
    const turns = history.get(sessionId);
    const hit = turns ? turns.get(turn) : null;
    if (hit) return hit;
    // 重启后内存历史为空，但磁盘上的最后一轮还在：只有 session 和 turn 都对得上才算数。
    // 不做「退回该会话最后一轮」的兜底——那会把别的一轮的数字贴到这一行上。
    const last = state.last;
    if (last && last.sessionId === sessionId && last.turn === turn) return last;
    return null;
  }

  /**
   * 会话日志回填（见 prefill.js）。
   *
   * 为什么需要它：实时口径靠订阅 `session/event`，只看得到「插件挂载之后」的用量。
   * 一轮跑到一半挂载、或重启/升级之后，该轮早先的步数全都看不到——踩过 turn 68
   * 插件只记到末尾 4 步（0.0168），日志全量 1.4368，差 85 倍。用户的判断标准
   * （m06933）是「升级后历史必须继续显示」，所以这些行必须从日志补回来。
   *
   * 三条边界，都不能越：
   *  1. **只补，不覆盖**：日志里没有积分字段（`assistant/message` 的 usage 只有 token），
   *     实时测到的 `creditsTurn` 只能来自实时口径，回填的记录里 creditsTurn 留 null，
   *     由 CREDITS_VER 保证重启后不会被误清。
   *  2. **只补已结束的轮次**：正在跑的那一轮让实时口径记，抢着写会把半截数字定格。
   *  3. **按需触发**：客户端问哪一行才扫哪个会话，扫到的整场结果按会话缓存
   *     BACKFILL_TTL_MS，滚屏时十几行也只扫一两次。
   */
  const backfills = new Map();

  /** 该会话是否「扫过至少一次且当前不在扫」：用来把 pending 和「确实没有」分开。 */
  function backfillSettled(sessionId) {
    const entry = backfills.get(sessionId);
    return Boolean(entry) && entry.done === true && !entry.running;
  }

  /**
   * 扫一个会话的日志，把已结束的轮次补进 history。
   *
   * 两种动作：
   *  - **补缺**：本机完全没有该轮记录 → 直接新增。
   *  - **抬残段**：本机有记录、但金额明显小于日志全量 → 把金额改成全量。
   *    插件中途挂载/重启时，该轮只记到末尾几步（turn 68：0.0168 vs 1.4368）。
   *    严格用 `>` 判断，所以抬过一次之后金额相等，不会再抬（幂等）。
   */
  async function runBackfill(sessionId) {
    const file = sessionFileOf(DSH_HOME, sessionId);
    if (!file) return null;
    let scan;
    try {
      scan = await scanSession(file, (usage, model, ts) => costOf(usage, model, cfg, ts));
    } catch (error) {
      log('backfill failed', sessionId, String((error && error.message) || error));
      return null;
    }
    // 子代理会话不参与：它们的消耗由上游积分统一计入所属主轮，实时口径也不单独展示。
    if (scan.subagent) return { added: 0, total: 0 };
    let added = 0;
    let raised = 0;
    let cleared = 0;
    for (const [turn, rec] of scan.records) {
      if (!rec.ended) continue;
      if (!Number.isFinite(rec.amount)) continue;
      const known = recordFor(sessionId, turn);
      if (known) {
        const raisedRecord = raisedRecordOf(known, rec);
        if (!raisedRecord) {
          // 扫过日志、金额也没更大：说明本机这条不是残段（或日志恰好缺这一段）。
          // 必须把 partial 定型为 false（true 和 null 都要定），否则每次轮询都会再排一次扫描
          // ——TTL 只是限速，不是终止，这一行会永远每秒举手。
          if (known.partial !== false) {
            // 不原地改 known：它可能是 state.last（重启后兜底那一条），改它进不了 history，
            // historySnapshot() 抓不到。统一走 insertRecord 复制一份定型后的记录。
            const settled = { ...known, partial: false, costVer: COST_VER, byDay: rec.byDay };
            insertRecord(settled);
            if (state.last && state.last.sessionId === sessionId && state.last.turn === turn) {
              state.last = settled;
            }
            cleared += 1;
          }
          continue;
        }
        // 刻意不调 addToday 补差额：「今日」是人民币实时口径，只统计本机观测到的；
        // 而且当天若已归零，todayAfter 会把差额当成「当天第一笔」覆盖整个累计
        // （见 index.js:230-233），那是比少算更糟的错误值。宁可今日少算这段。
        //
        // 不原地改 known：recordFor 可能返回的是 state.last（重启后兜底那一条），
        // 改它不会进 history，historySnapshot() 抓不到，落盘后就白改了。
        insertRecord(raisedRecord);
        if (state.last && state.last.sessionId === sessionId && state.last.turn === turn) {
          state.last = raisedRecord;
        }
        raised += 1;
        continue;
      }
      const record = {
        sessionId,
        turn,
        amount: rec.amount,
        tokens: rec.tokens,
        model: rec.model,
        provider: rec.provider,
        ts: rec.ts,
        reason: null,
        // 日志扫描已按事件时间拆好日；老日志同样有逐条 time。
        byDay: rec.byDay,
        // 日志里没有积分读数，如实留空；不编 0，也不冒充实测值。
        creditsTurn: null,
        creditsVer: CREDITS_VER,
        costVer: COST_VER,
        // 这轮金额来自日志全量（只补 ended 的），不是残段，别再三番五次去抬它。
        partial: false,
      };
      insertRecord(record);
      added += 1;
    }
    // 一次补几十轮时只落一次盘：rememberRecord 每次都会快照全量历史，
    // 循环里调它会变成 O(n²) 的重复序列化。
    if (added > 0 || raised > 0 || cleared > 0) {
      state.history = historySnapshot();
      saveState(state);
      log(
        'backfilled',
        sessionId,
        'new=' + added,
        'raised=' + raised,
        'cleared=' + cleared,
        'of=' + scan.records.size,
      );
    }
    return { added, raised, cleared, total: scan.records.size };
  }

  /** 只放进内存 Map 并维持上限，不做快照、不落盘（由调用方统一做）。 */
  function insertRecord(record) {
    let turns = history.get(record.sessionId);
    if (!turns) {
      turns = new Map();
      history.set(record.sessionId, turns);
    }
    turns.set(record.turn, record);
    if (turns.size > HISTORY_TURNS) turns.delete(turns.keys().next().value);
    while (history.size > HISTORY_SESSIONS) {
      const oldest = history.keys().next().value;
      if (oldest === undefined) break;
      history.delete(oldest);
    }
  }

  /** 排队扫一个会话；同一会话同时只跑一个，扫完后 TTL 内不再重扫。 */
  function scheduleBackfill(sessionId) {
    if (!cfg.backfill || !sessionId) return false;
    const now = Date.now();
    const entry = backfills.get(sessionId);
    if (entry && entry.running) return true;
    if (entry && entry.done === true && now - entry.at <= BACKFILL_TTL_MS) return true;
    // 控制并发：超了就等下一拍再排，不在这里排队等待。
    if ([...backfills.values()].filter((it) => it.running).length >= BACKFILL_CONCURRENCY) {
      return false;
    }
    const next = { at: now, running: true, done: Boolean(entry && entry.done), added: 0 };
    backfills.set(sessionId, next);
    void runBackfill(sessionId)
      .then((result) => {
        next.added = result ? result.added : 0;
      })
      .catch(() => {
        next.added = 0;
      })
      .finally(() => {
        next.running = false;
        next.done = true;
        next.at = Date.now();
      });
    return true;
  }

  function finalizeTurn(sessionId, reason, subagent) {
    const agg = aggs.get(sessionId);
    if (!agg) return;
    aggs.delete(sessionId);
    // 是否「残段」：本轮起跑时插件在不在。没看到 turn/start 就说明这一轮的
    // 早先几步（乃至大半个轮次）没被订阅到——turn 68 只记到末尾 4 步，0.0168 对全量 1.4368。
    // 标出来，回填才会来抬它（见 payloadFor 的 wantsBackfill）。
    const partial = !starts.has(sessionId + '#' + agg.turn);
    starts.delete(sessionId + '#' + agg.turn);
    const record = {
      sessionId,
      turn: agg.turn,
      amount: agg.amount,
      tokens: agg.tokens,
      model: agg.model,
      provider: agg.provider,
      ts: agg.ts,
      reason: (reason && reason.kind) || null,
      // Per-day split so "today" does not inherit a midnight-crossing turn whole.
      byDay: agg.byDay,
      // 积分「本轮」只在主会话定格时才有值；子代理并入所属主轮，所以这里留空。
      creditsTurn: null,
      // 版本标记：带它才说明 creditsTurn 是「本进程内实测」，可以跨重启保留。
      creditsVer: CREDITS_VER,
      costVer: COST_VER,
      partial,
    };
    rememberRecord(record);
    addToday(record.amount, record.ts);
    // 子代理的消耗记在同一个上游累加器里，所以不单独定格——它会并入所属主轮的差值。
    if (!subagent) void freezeCredits(record);
    if (subagent) {
      // Real spend for the day total, but never the footer of the conversation on screen.
      saveState(state);
      return;
    }
    state.last = record;
    state.seq += 1;
    saveState(state);
    log('turn end', record.turn, record.amount.toFixed(4), record.model, record.reason);
  }

  /**
   * 磁盘上恢复的基线是否**已经属于这一轮**。
   *
   * 按轮次存基线之后这条判断变得简单：直接问「这一轮有没有基线」。
   * 两个区任意一个有就算有——turn/start 时还不知道这一轮走哪个 provider，
   * 所以基线本来就是两个区一起记的。
   */
  function baselineCovers(sid, turn) {
    const key = turnKeyOf(sid, turn);
    if (!key) return false;
    for (const region of CREDITS_REGIONS) {
      if (ledger.getBaseline(region, key)) return true;
    }
    return false;
  }

  function onSessionEvent(session, event) {
    const sid = session && session.id;
    if (!sid || !event) return;
    const type = event.type;
    const data = event.data || {};
    if (type === 'turn/start') {
      // 记下「这一轮起跑时插件在场」：定格时据此判断记录是否为残段（见 finalizeTurn）。
      const startTurn = num(data.turn, null);
      if (startTurn !== null) starts.add(sid + '#' + startTurn);
      if (!isSubagent(session, sid)) void rebaseCredits(sid, startTurn);
      return;
    }
    /**
     * Fold one usage-bearing event into this turn's aggregate.
     *
     * `assistant/message` is the conversation's own usage; `compaction/summary`
     * is the summarizer LLM call that replaces part of the history. The latter
     * is billed as a separate request (its prompt does not share the conversation
     * prefix, so it usually lands at full input price) and must be counted too,
     * otherwise every compacted turn is under-reported.
     */
    const foldUsage = (turn, usage, model, provider, ts) => {
      if (!usage || typeof usage !== 'object') return;
      const amount = costOf(usage, model, cfg, ts);
      if (amount === null) return;
      const tokens =
        num(usage.inputTokens, 0) + num(usage.cacheReadTokens, 0) + num(usage.outputTokens, 0);
      /**
       * 插件可能在轮次**中途**挂载（重挂载插件、重启后接着跑），那样就收不到 turn/start，
       * 差值也就没有基线。这里用「本轮第一条 usage 事件」补记一次：
       * 它是插件能观测到的该轮最早时刻，从此刻起的消耗仍然能如实算出来
       * （只少了挂载前那几步，比整轮显示「—」好得多）。
       *
       * 补记只补**一次**：若每条消息都补，基线一路前移，定格差值只剩最后一步。
       * 按轮次存基线后「补过没有」可以直接问 `baselineCovers`，不再需要 `fallbackRebased` 集合。
       */
      if (!isSubagent(session, sid)) {
        if (!baselineCovers(sid, turn)) void rebaseCredits(sid, turn);
      }
      let agg = aggs.get(sid);
      if (!agg || agg.turn !== turn) {
        agg = { turn, amount: 0, tokens: 0, model, provider, ts, byDay: {} };
        aggs.set(sid, agg);
      }
      agg.amount += amount;
      // Split by the event's own day: a turn that crosses midnight is billed on
      // both days, so the footer's "today" must not move the whole turn.
      const dayKey = beijingParts(ts).day;
      agg.byDay[dayKey] = (agg.byDay[dayKey] || 0) + amount;
      agg.tokens += tokens;
      agg.ts = ts;
      if (model) agg.model = model;
      if (provider) agg.provider = provider;
      /**
       * 记录本轮**累计** token 数，供并发时的占比分摊（见 ledger.estimate）。
       *
       * 必须是累计值而不是这一条消息的：分摊比的是「这一轮总共烧了多少」，
       * 用单条消息的数会让长轮次的分母永远偏小，把它自己的份额算得过分小。
       * 放在 agg 累加之后，取的就是累计。
       */
      if (!isSubagent(session, sid)) {
        ledger.bumpTokens(regionOfProvider(agg.provider), sid + '#' + turn, agg.tokens);
      }
    };
    if (type === 'compaction/start') {
      const id = data.compactionId;
      const turn = num(data.turn, null);
      if (typeof id === 'string' && turn !== null) compactionTurns.set(id, turn);
      return;
    }
    if (type === 'assistant/message' || type === 'compaction/summary') {
      let turn = num(data.turn, null);
      if (type === 'compaction/summary' && turn === null) {
        // The summary event has no turn; pair it with compaction/start by id.
        const id = data.compactionId;
        const mapped = typeof id === 'string' ? compactionTurns.get(id) : null;
        turn = num(mapped, null);
        if (turn !== null && typeof id === 'string') compactionTurns.delete(id);
        if (turn === null) {
          const agg = aggs.get(sid);
          turn = agg ? agg.turn : null;
        }
      }
      if (turn === null) return;
      const ts = num(event.time, Date.now());
      if (type === 'assistant/message') {
        const source = (data.message && data.message.source) || {};
        foldUsage(turn, data.usage, source.model || null, source.provider || null, ts);
      } else {
        foldUsage(turn, data.usage, data.model || null, data.provider || null, ts);
      }
      return;
    }
    if (type === 'turn/end') {
      finalizeTurn(sid, data.reason, isSubagent(session, sid));
    }
  }

  function isSubagent(session, sid) {
    if (subagentSessions.has(sid)) return true;
    const header = session && session.header;
    return Boolean(header && header.origin === 'subagent');
  }

  function payloadFor(req) {
    let sessionId = '';
    let turn = null;
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      sessionId = url.searchParams.get('session') || '';
      const rawTurn = url.searchParams.get('turn');
      if (rawTurn !== null && rawTurn !== '') {
        const parsed = Number(rawTurn);
        if (Number.isSafeInteger(parsed)) turn = parsed;
      }
    } catch {
      sessionId = '';
      turn = null;
    }
    // 只按「这一行自己的」记录回答：指定了 session/turn 却查不到时如实返回空，
    // 绝不退回全局最后一轮——那正是把别的会话、别的模型的数字贴到这一行的原因。
    const scoped = sessionId !== '' || turn !== null;
    let record = scoped ? recordFor(sessionId, turn) : state.last;
    /**
     * A turn that is still running has no persisted record yet. Synthesize one
     * from the live aggregate so the footer's row can show "含本轮累计" in real
     * time (the user asked for a live per-turn cumulative).
     */
    const live = sessionId ? aggs.get(sessionId) : null;
    if (!record && live && live.turn === turn) {
      record = {
        sessionId,
        turn,
        amount: live.amount,
        tokens: live.tokens,
        model: live.model,
        provider: live.provider,
        ts: Date.now(),
        reason: null,
        byDay: live.byDay,
        creditsTurn: null,
        creditsVer: CREDITS_VER,
        costVer: COST_VER,
        partial: false,
      };
    }
    // 这一行需要回填的两种情况：
    //  1. 本机完全没有记录（插件挂载前的轮次、或重启/升级后）→ 补缺；
    //  2. 有记录但 `partial` 不是 false（true=已确认残段，null=老记录未核实）→ 抬/核成全量。
    //     只看 `!record` 会漏掉第 2 种：turn 68 有记录（0.0168），于是永远补不上。
    // 扫描是异步的，这一拍先如实回答，并告诉客户端「还在补」，它下一拍再来问就有数了。
    // 只对「明确问了 session+turn」的请求补：不带参数的请求是全局最后一轮，没有行可补。
    const wantsBackfill =
      cfg.backfill &&
      scoped &&
      sessionId !== '' &&
      turn !== null &&
      (!record || record.partial !== false);
    if (wantsBackfill) scheduleBackfill(sessionId);
    // 「正在补」与「补过了确实没有」必须分开：前者让客户端下一拍再问，
    // 后者要让它按普通查询未命中处理（否则日志里没有的轮次会被无限重试）。
    const pending = wantsBackfill && !backfillSettled(sessionId);
    // 今日 = 当天所有轮次金额之和，从 history 派生（见 todayFromHistory 注释）。
    // 不再读 state.todayAmount：那是增量累加器，回填进来的轮次进不去。
    // 必须按这一行自己的渠道算：页脚一行一个口径，把别的渠道的钱加进来就是编数
    // （踩过：原生 DeepSeek 的行显示「今日 ¥20.30」，其中 ¥17.91 是 workbuddy 的）。
    const provider = record ? record.provider : null;
    /**
     * 今日只在**这一行确实有记录**时给数。
     *
     * 没记录就没有渠道，而「今日」是按渠道分口径的（见上面 why）。此时 `provider` 是 null，
     * `regionOfProvider(null)` 会落到默认的 `'cn'`，于是没记录的行会读到**国内版**的今日
     * （踩过：查一个还没定格的轮次，`today` 返回 517.16，那是 cn 区的 committed）。
     * 宁可这一项空着，也不能拿另一个区的钱冒充这一行的今日。
     */
    const now = Date.now();
    const dayNow = beijingParts(now).day;
    const liveToday =
      live && live.provider === provider && live.byDay && Number.isFinite(live.byDay[dayNow])
        ? live.byDay[dayNow]
        : 0;
    // 今日合计 = 已结束轮次 + 进行中轮（用户要求实时；显示在悬浮提示里）。
    const today = cfg.showToday && record ? currentTodayAmount(provider) + liveToday : null;
    /**
     * 这一行是不是「今天」的轮次。不是的话，客户端把标签换成「当日」，数值换成
     * 该轮所在日**截至该轮结束**的累计（见 dayFromHistory 注释）。
     *
     * 判日用记录自己的 `ts`（turn/end 时刻），与 todayFromHistory 的归日口径一致。
     */
    const sameDay =
      Boolean(record) &&
      Number.isFinite(record.ts) &&
      beijingParts(record.ts).day === beijingParts(Date.now()).day;
    const dayUsage =
      cfg.showToday && record && Number.isFinite(record.ts)
        ? dayFromHistory(allRecords(), record.ts, provider)
        : null;
    const creditsDay =
      cfg.showToday && record && Number.isFinite(record.ts) && !sameDay
        ? creditsDayFromHistory(allRecords(), record.ts, provider)
        : null;
    /**
     * 含本轮累计：该轮所在日 0 点 → 该轮结束（含本轮）的合计。
     *
     * 进行中的轮取实时值（已结束轮次 + 本轮已花），因为用户要的正是
     * 「到这一轮为止花了多少」，而不是「今天现在花了多少」。
     */
    const byDayOfRecord = record && Number.isFinite(record.ts) ? beijingParts(record.ts).day : null;
    const cumulative =
      cfg.showToday && record && Number.isFinite(record.ts)
        ? dayFromHistory(allRecords(), record.ts, provider) +
          (live && live.turn === turn && live.provider === provider && live.byDay
            && Number.isFinite(live.byDay[byDayOfRecord])
            ? live.byDay[byDayOfRecord]
            : 0)
        : null;
    const creditsCumulative =
      cfg.showToday && record && Number.isFinite(record.ts)
        ? creditsDayFromHistory(allRecords(), record.ts, provider)
        : null;
    // 只有 WorkBuddy 的轮次才用积分显示；其他 provider 仍按本地价格表算人民币。
    // 没有 provider 的记录（0.1.0 写入的旧磁盘记录）一律按人民币，不猜。
    // 这里只看 provider，不看 credits.available：否则一次积分轮询抖动就会把
    // 已经结算好的 WorkBuddy 行临时改回人民币，看起来像数据错乱。
    const useCredits = Boolean(record) && isWorkBuddy(provider);
    const region = regionOfProvider(provider);
    /**
     * 本区是否确认免费（上游对已作答的每一轮都明确回了 0 积分，见 pollRegion）。
     *
     * 免费区的轮次不该退回人民币：那会拿本地价格表给一次**没有扣费**的调用编出金额
     * （踩过：国际版 `turns=418 total=0`，页脚却显示「本轮 ¥1.93 · 今日 ¥4.38」）。
     * 这种行如实显示「0 积分」——这是上游亲口说的数，不是折算。
     */
    const zeroCredit = Boolean(creditsByRegion[region] && creditsByRegion[region].zeroCredit);
    /** 这一行所属区的积分槽；下面所有积分字段都从它取，不再跨区串味。 */
    const slotOfRow = creditsByRegion[region] || credits;
    const creditsTurn = zeroCredit
      ? 0
      : record && Number.isFinite(record.creditsTurn)
        ? record.creditsTurn
        : null;
    return {
      ok: true,
      seq: state.seq,
      enabled: cfg.enabled,
      showToday: cfg.showToday,
      currency: cfg.currency,
      scoped,
      // 告诉客户端「这一行还没补到，下一拍再问」，让它别把这行当成永久留白。
      pending,
      turn: record ? record.turn : null,
      amount: record ? record.amount : null,
      tokens: record ? record.tokens : null,
      model: record ? record.model : null,
      /** 括号里该显示的名字：内部路由 id 换成产品名（见 modelDisplayName）。 */
      modelName: record ? modelDisplayName(record.model) : null,
      /**
       * 渠道标记，只认「原始模型 id」的自带后缀，不认 provider。
       *
       * `workbuddy-global` 里有一条 id 不带 `-sg`（`deepseek-v4.1-flash`），也有一条带
       * （`deepseek-v4.1-flash-sg`）。旧做法按 provider 一律补 `-sg`，把前者也标成了
       * 新加坡渠道，页脚再也分不出两者（用户 m05182：之前能区分出 -sg 新加坡渠道）。
       */
      modelTag: record && String(record.model).endsWith('-sg') ? 'sg' : '',
      provider,
      ts: record ? record.ts : null,
      reason: record ? record.reason : null,
      todayUsage: cfg.showToday ? today : null,
      /** 老行的「当日」：该轮所在日、截至该轮的累计；今天的行为 null（客户端不读）。 */
      dayUsage: cfg.showToday && !sameDay ? dayUsage : null,
      /** 这一行是不是今天的轮次：老客户端据此决定「今日」还是「当日」。 */
      sameDay,
      /** 含本轮累计：该轮所在日 0 点 → 该轮结束（含本轮）的金额，进行中轮实时。 */
      cumulative,
      /** 含本轮累计的积分版（WorkBuddy 行用）。 */
      creditsCumulative,
      credits: {
        available: useCredits,
        // 本轮 = turn/start 基线到 turn/end 累计的差，只属于这一行自己的记录。
        turn: useCredits ? creditsTurn : null,
        // 今日 = 当天各轮定格 creditsTurn 之和（按渠道），不再用「上游累计 − 当日基线」：
        // 上游累计活在 workbuddy 进程内存里，DSH 一重启就从 0 重来，于是「今日」被砍成
        // 重启后那一小截（踩过：本轮 31.94 · 今日 0.57，本轮比今日还大）。
        // 与人民币「今日」同一套派生方式：从 history 求和，重启/重挂载都不丢。
        // 这是全局口径，与该行是不是 WorkBuddy 轮次无关：否则普通轮次一问就把今日抹成 null。
        today: cfg.showToday && record ? currentTodayCredits(provider) : null,
        /** 老行的「当日」积分；今天的行为 null（客户端不读）。 */
        dayUsage: cfg.showToday && !sameDay ? creditsDay : null,
        /** 含本轮累计的积分（与顶层 creditsCumulative 同值，放在这里方便客户端取）。 */
        cumulative: useCredits ? creditsCumulative : null,
        last: useCredits && Number.isFinite(slotOfRow.last) ? slotOfRow.last : null,
        error: slotOfRow.error,
        /** 这一行所属的区（cn / global），排查时一眼能看出它读的是哪一份累计。 */
        region,
        /** 本区确认免费：上游明确回了 0 积分，这一行的「本轮 0」是实测而不是没测到。 */
        free: zeroCredit,
        // 只为诊断：上游累计（进程级、重启归零）。顶层这三个字段是 cn 的兼容视图，
        // 按区看请用下面的 `regions`。
        detected: credits.available,
        total: credits.total,
        baseline: credits.baseline,
        todayStart: credits.todayStart,
        committed: credits.committed,
        day: credits.day,
        origin: creditsOrigin,
        // 按区的诊断视图：两个区的累计互不相干，混在一个字段里没法排查。
        regions: Object.fromEntries(
          CREDITS_REGIONS.map((region) => {
            const slot = creditsByRegion[region];
            return [
              region,
              {
                detected: slot.available,
                total: slot.total,
                baseline: slot.baseline,
                todayStart: slot.todayStart,
                committed: slot.committed,
                day: slot.day,
                account: slot.account,
                error: slot.error,
              },
            ];
          }),
        ),
      },
      // Diagnostics: tells whether the patch row's `config:` block reached `apply`.
      config: {
        source: rawConfig && typeof rawConfig === 'object' ? 'patch' : 'defaults',
        keys: rawConfig && typeof rawConfig === 'object' ? Object.keys(rawConfig) : [],
      },
    };
  }

  ctx.inject(['webServer'], (inner) => {
    inner.effect(() =>
      inner.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        handler: (req, res) => {
          try {
            res.writeHead(200, JSON_HEADERS);
            res.end(JSON.stringify(payloadFor(req)));
          } catch (error) {
            res.writeHead(500, JSON_HEADERS);
            res.end(JSON.stringify({ ok: false, error: String(error && error.message) }));
          }
        },
      }),
    );
    inner.effect(() => {
      try {
        creditsOrigin = inner.webServer.getOrigin();
      } catch (error) {
        creditsOrigin = '';
        credits.error = 'origin: ' + String((error && error.message) || error);
      }
      if (!creditsOrigin) return;
      void pollCredits();
      const timer = setInterval(() => void pollCredits(), CREDITS_POLL_MS);
      return () => clearInterval(timer);
    });
    inner.on('session/event', onSessionEvent);
    inner.on('subagent/start', (info) => {
      if (info && info.id) subagentSessions.add(info.id);
    });
    inner.on('subagent/end', (info) => {
      if (info && info.id) subagentSessions.delete(info.id);
    });
    inner.on('session/disposed', (session) => {
      if (session && session.id) {
        aggs.delete(session.id);
        subagentSessions.delete(session.id);
      }
    });
    log('route ready', ROUTE_PATH, 'enabled=' + cfg.enabled);
  });
}

/**
 * 轮次台账：按 `sessionId#turn` 记「起跑时的上游累计」和「本轮累计 token」，
 * 把上游那个**只有总数**的累加器切成本轮消耗，并在并发时按 token 占比分摊。
 *
 * 为什么做成模块级工厂而不是写在 `apply` 闭包里：闭包里的东西**无法从外部测到**。
 * 之前正是如此——`probe-alloc.mjs` 只能复刻一份算法，于是「复刻对了」被当成「真实代码对了」；
 * 而闭包里曾有一段孤立注释把三个函数整块注释掉，`node --check` 与 selftest 都没报。
 */
export function createTurnLedger(options) {
  const limit = Math.max(1, num(options && options.limit, 64));
  /** `region -> Map<'sessionId#turn', { at, total, tokens, credit }>` */
  const baselines = new Map();
  /** `region -> Map<'sessionId#turn', tokens>`，随 assistant/message 增长 */
  const tokens = new Map();

  function mapOf(store, region) {
    let map = store.get(region);
    if (!map) {
      map = new Map();
      store.set(region, map);
    }
    return map;
  }

  function keyOf(sessionId, turn) {
    if (!sessionId || !Number.isFinite(turn)) return null;
    return sessionId + '#' + turn;
  }

  /** 记下某一轮起跑时的上游累计。`tokenCount` 是该轮此刻已观测到的 token 数。 */
  function setBaseline(region, key, total, tokenCount) {
    if (!key || !Number.isFinite(total)) return;
    const map = mapOf(baselines, region);
    // 同一轮重复设基线时保留**最早**那一次：turn/start 才是真正的起点，
    // 后面的调用（中途挂载补记）只会更晚，覆盖就把这轮前半段的花费丢掉了。
    if (map.has(key)) return;
    map.set(key, {
      at: Date.now(),
      total,
      tokens: Number.isFinite(tokenCount) ? tokenCount : 0,
      /**
       * 别人定格时分给这一轮、但这一轮还没定格的份额。
       *
       * 为什么需要它：并发时 A 先定格，会从窗口增量里拿走自己那份；但上游累加器
       * 不会因此减少，B 定格时看到的 `total − B 的基线` 仍然包含 A 已经认领的那部分。
       * 若 B 再按比例分一次，同一笔钱就被认领两遍（探针实测：B 拿到 0.08 而真实是 0.02）。
       */
      credit: 0,
    });
    while (map.size > limit) map.delete(map.keys().next().value);
  }

  function getBaseline(region, key) {
    if (!key) return null;
    const map = baselines.get(region);
    return map ? map.get(key) || null : null;
  }

  function bumpTokens(region, key, tokenCount) {
    if (!key || !Number.isFinite(tokenCount)) return;
    const map = mapOf(tokens, region);
    map.set(key, tokenCount);
    const base = getBaseline(region, key);
    if (base) base.tokens = tokenCount;
    while (map.size > limit) map.delete(map.keys().next().value);
  }

  /** 本区里「除 key 之外还活着」的轮次及其 token 数。 */
  function liveOthers(region, key) {
    const out = [];
    const map = tokens.get(region);
    if (!map) return out;
    for (const [otherKey, count] of map) {
      if (otherKey === key) continue;
      if (!getBaseline(region, otherKey)) continue;
      out.push([otherKey, count]);
    }
    return out;
  }

  /**
   * 只读估算：这一轮应分到多少积分。**不改任何状态**。
   *
   * 为什么必须只读：它在定格的重试循环里被调用多次（见 freezeCredits 的 measure）。
   * 若在这里就记账/前移别人的基线，重试三次就会分摊三遍。
   * 真正的记账在 `commit` 里，定格出最终值之后只做一次。
   *
   * 公式：`本轮 = 已到账的 credit + 本窗口增量的 token 占比份额`
   *  - `credit`：别人定格时分给这一轮、但这一轮还没定格的份额；
   *  - `delta`：从「我的基线」到「现在」的累计增量。基线会在别人定格时前移
   *    （见 commit），所以 delta 只覆盖「上一笔结算之后」这一段，不会重复算。
   */
  function estimate(sessionId, turn, region, totalNow) {
    const key = keyOf(sessionId, turn);
    const base = getBaseline(region, key);
    if (!base || !Number.isFinite(base.total) || !Number.isFinite(totalNow)) return null;
    const delta = totalNow - base.total;
    // 累计回落（上游抖动、或换进程后基线失效）：这一拍算不出来，别编数。
    if (delta < 0) return null;
    const credit = Math.max(0, num(base.credit, 0));
    // 本轮 token 用**台账里记的累计值**，不用传进来的瞬时值：台账是唯一真源，
    // 传值容易在重试时前后不一致。
    const mine = Math.max(0, num(base.tokens, 0));
    let others = 0;
    for (const [, count] of liveOthers(region, key)) {
      others += Math.max(0, num(count, 0));
    }
    const share = allocateByShare(delta, mine, others);
    if (share === null) return credit > 0 ? credit : null;
    return credit + share;
  }

  /**
   * 结算记账：把本轮认领的份额落账，并把窗口里剩下的部分记给还活着的其它轮次。
   *
   * 只在定格出最终值之后调用**一次**。做完两件事：
   *  1. 其它轮次的基线前移到 `totalNow`，并把 `delta − 本轮份额` 按 token 占比记到它们的
   *     `credit` 上——这笔钱已经在这个窗口里被结算过了，不能让它们下次再认领一遍。
   *  2. 本轮自己从表里摘掉由调用方负责（定格末尾统一 `drop`）。
   */
  function commit(sessionId, turn, region, totalNow, value) {
    const key = keyOf(sessionId, turn);
    const base = getBaseline(region, key);
    if (!base || !Number.isFinite(base.total) || !Number.isFinite(totalNow)) return;
    const delta = totalNow - base.total;
    if (!(delta > 0)) return;
    const live = liveOthers(region, key);
    const rest = delta - Math.max(0, num(value, 0));
    if (rest <= 0 || live.length === 0) return;
    let totalTokens = 0;
    for (const [, count] of live) totalTokens += Math.max(0, num(count, 0));
    for (const [otherKey, count] of live) {
      const otherBase = getBaseline(region, otherKey);
      if (!otherBase) continue;
      // 基线只向前：其它轮次可能比本轮的基线更晚（后开始），前移到 totalNow 仍然成立。
      otherBase.total = Math.max(otherBase.total, totalNow);
      const own = Math.max(0, num(count, 0));
      const share = totalTokens > 0 ? own / totalTokens : 1 / live.length;
      otherBase.credit = Math.max(0, num(otherBase.credit, 0)) + rest * share;
    }
  }

  /** 定格后把这一轮从两张表里摘掉，免得已结束的轮次继续压低后续轮次。 */
  function drop(sessionId, turn, region) {
    const key = keyOf(sessionId, turn);
    if (!key) return;
    const tokenMap = tokens.get(region);
    if (tokenMap) tokenMap.delete(key);
    const baseMap = baselines.get(region);
    if (baseMap) baseMap.delete(key);
  }

  function has(region, key) {
    return Boolean(getBaseline(region, key));
  }

  return { keyOf, setBaseline, getBaseline, bumpTokens, estimate, commit, drop, has, liveOthers };
}

export default { name: 'dsh-cost-footer', apply };
