/**
 * Host half of turn-cost-footer.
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
const STATE_FILE = path.join(DSH_HOME, '.turn-cost-footer.json');
const ROUTE_PATH = '/turn-cost-footer/turn.json';
/**
 * WorkBuddy 自己的只读用量路由。`detail=fast` 只返回本地累计，不查远端账户，适合每秒轮询。
 * 倍率由上游在扣费时算好（`turnCredits` 里已是实际扣掉的积分），本插件不做任何换算。
 */
const WORKBUDDY_USAGE_PATH = '/plugins/dsh-connect-workbuddy/usage';
const WORKBUDDY_REGION = 'cn';
const CREDITS_POLL_MS = 1000;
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
 * 有界性：history 本身有上限（每会话 HISTORY_TURNS 轮，落盘快照 HISTORY_TURNS*4 条），
 * 所以这里不会无界遍历。
 */
export function todayFromHistory(records, now) {
  const day = beijingParts(now).day;
  let sum = 0;
  for (const rec of records || []) {
    if (!rec || !Number.isFinite(rec.amount)) continue;
    // 没有 ts 的记录无法归日，宁可不算也不猜成「今天」。
    if (!Number.isFinite(rec.ts)) continue;
    if (beijingParts(rec.ts).day !== day) continue;
    sum += rec.amount;
  }
  return sum;
}

function emptyState() {
  return { seq: 0, last: null, todayDay: '', todayAmount: 0, credits: null, history: [] };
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
  const started = Math.round(Date.now() - process.uptime() * 1000);
  return `${process.pid}-${started}`;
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
  const committed = Number.isFinite(live.committed) ? live.committed : 0;
  const next = {
    day,
    todayStart: Number.isFinite(live.todayStart) ? live.todayStart : null,
    committed,
    seen: total,
    proc,
  };
  // 1. 跨日：今日归零，committed 与回落基准一起清空。
  if (live.day !== day) {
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
  const sameProc = Boolean(saved) && Boolean(proc) && str(saved.proc, '') === proc;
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
      }
      state.todayDay = str(raw.todayDay, '');
      state.todayAmount = num(raw.todayAmount, 0);
      // 每轮结算的落盘历史：没有它，重启/重挂载之后所有旧行只能留白（「本轮 —」）。
      if (Array.isArray(raw.history)) {
        for (const rec of raw.history) {
          const parsed = historyRecordOf(rec);
          if (parsed) state.history.push(parsed);
        }
      }
      if (raw.credits && typeof raw.credits === 'object') {
        state.credits = {
          turn: num(raw.credits.turn, null),
          // 诊断用：最近一次读到的上游累计（进程级，重启归零）。
          total: num(raw.credits.total, null),
          baseline: num(raw.credits.baseline, null),
          day: str(raw.credits.day, ''),
          todayStart: num(raw.credits.todayStart, null),
          // 今日在「已结束的上游进程」里计过的部分，跨重启累加。
          committed: num(raw.credits.committed, 0),
          seen: num(raw.credits.seen, null),
          // 写这条状态时的 Host 进程标识（见 hostProcId），用来判断累计是否换了进程。
          proc: str(raw.credits.proc, ''),
          today: num(raw.credits.today, null),
        };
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

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig);
  const state = loadState();
  /** sessionId -> in-progress Turn aggregate */
  const aggs = new Map();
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
  /**
   * 基线只在**同一个 Host 进程**里才有意义：它记的是「本进程的累计读到过多少」。
   * 换进程后上游累计从 0 重来，把旧进程的基线搬过来只会算出负数或一个跨进程的大数
   * （踩过：页脚显示「本轮 70.41」这种荒谬值）。所以只在落盘的 `proc` 与本进程一致时恢复。
   */
  const sameProcState = Boolean(state.credits) && str(state.credits.proc, '') === proc;
  // 老版本（0.2.1 及以前）写盘的记录里 creditsTurn 是在「跨进程基线」上算出来的，可能是
  // 荒谬值（踩过：重启后某行显示「本轮 70.41」）。本版本起每条记录都带 CREDITS_VER 标记，
  // 带标记的是「定格当时本进程内测到的真实差值」，换进程也不会让它失效，必须保留——
  // 否则重启后每一行都变成「本轮 —」，把已经算出来的数丢掉。
  if (state.last && !hasCreditsVer(state.last)) state.last.creditsTurn = null;
  /**
   * 「本轮」也是这样：它是「本进程的累计 − 本进程某轮开头的累计」，换了进程就失去了
   * 比较对象。落盘的那个 turn 值（以及最后一轮记录上的 creditsTurn）只在同一进程里
   * 才可信，否则页脚会一直贴着一个跨进程的旧数（踩过：重启后某行显示「本轮 70.41」）。
   */
  const credits = {
    available: false,
    total: null,
    baseline: sameProcState && Number.isFinite(state.credits.baseline) ? state.credits.baseline : null,
    turn: sameProcState && state.credits ? state.credits.turn : null,
    last: null,
    // 「今日积分」的当日基线：北京时间自然日内第一次读到的上游累计，落盘保留。
    day: state.credits ? state.credits.day : '',
    todayStart:
      state.credits && Number.isFinite(state.credits.todayStart) ? state.credits.todayStart : null,
    /**
     * 上游累计在本日「已经结束的进程」里计过的总数。
     *
     * 上游 turnCredits 只活在 workbuddy 进程内存里，重启归零。重启后 total 从 0 爬升，
     * 若仍用 total − todayStart 当今日，今日就被砍成重启后的那一小截。所以每次发现
     * 换了进程，就把上一个进程当天的 total − todayStart 累进这里，
     * 今日 = committed + (total − todayStart)。
     */
    committed: state.credits && Number.isFinite(state.credits.committed) ? state.credits.committed : 0,
    /** 上一次读到的上游累计，只用来判断「这次是不是回落了」。 */
    seen: state.credits && Number.isFinite(state.credits.seen) ? state.credits.seen : null,
    /** 本 Host 进程的标识；与落盘的值不同即判定上游累加器换了进程。 */
    proc,
    error: '',
    origin: '',
  };
  /** 上次把积分状态写盘的时间，用来限制定时落盘的频率。 */
  let lastCreditsPersist = 0;
  const log = (...args) => {
    if (cfg.debug) console.log('[turn-cost-footer]', ...args);
  };

  function isWorkBuddy(provider) {
    return /workbuddy/i.test(String(provider || ''));
  }

  async function pollCredits() {
    if (!credits.origin) return;
    try {
      const url =
        credits.origin +
        WORKBUDDY_USAGE_PATH +
        `?region=${WORKBUDDY_REGION}&detail=fast`;
      const response = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!response.ok) {
        credits.available = false;
        credits.error = 'http ' + response.status;
        return;
      }
      const data = await response.json();
      const tc = data && data.turnCredits;
      if (data && data.status === 'signed-in' && tc && Number.isFinite(tc.total)) {
        credits.available = true;
        credits.total = tc.total;
        credits.last = num(tc.last, null);
        credits.error = '';
        // 每次读到新累计都维护「今日」基线；跨日或上游回落时立刻落盘。
        if (rollCreditsDay()) {
          persistCredits();
          log('credits day baseline', credits.day, credits.todayStart);
        } else if (Date.now() - lastCreditsPersist >= CREDITS_PERSIST_MS) {
          // 定时刷新落盘的「今日」：Host 重启后第一拍还没读到上游时先顶上这个数。
          persistCredits();
        }
      } else {
        // 未登录 / 没有 turnCredits：静默退回人民币模式，不报错。
        credits.available = false;
        credits.error = 'not signed in';
      }
    } catch (error) {
      credits.available = false;
      credits.error = String((error && error.message) || error);
    }
  }

  /**
   * turn/end 时先补读一次再定格，避免每秒轮询的相位差漏掉最后一小步。
   * 差值写回**这一轮自己的记录**（而不是一个全局数），否则不同 provider 的行会共用同一个数。
   */
  async function freezeCredits(record) {
    await pollCredits();
    if (!credits.available || !Number.isFinite(credits.total)) return;
    if (Number.isFinite(credits.baseline)) {
      const delta = credits.total - credits.baseline;
      credits.turn = delta >= 0 ? delta : null;
    }
    credits.baseline = credits.total;
    if (record && isWorkBuddy(record.provider)) {
      record.creditsTurn = credits.turn;
      record.creditsVer = CREDITS_VER;
      // 主会话的最后一轮要能立刻在页脚上看到正确数，不用等下一轮覆盖。
      if (state.last && state.last.sessionId === record.sessionId && state.last.turn === record.turn) {
        state.last.creditsTurn = record.creditsTurn;
        state.last.creditsVer = record.creditsVer;
      }
      // rememberRecord 在 freezeCredits 之前就拍了快照（那时本轮积分还没测出来），
      // 这里必须重拍一次，否则落盘的历史里这一轮的 creditsTurn 永远是 null。
      state.history = historySnapshot();
    }
    persistCredits();
    log('credits frozen', credits.turn, credits.total);
  }

  /**
   * 每一轮开头（turn/start）把基线重置为当前累计，turn/end 时取差值。
   * 比「两次 turn/end 之差」准：它不包含两轮之间（空闲、子代理收尾）的消耗。
   * 必须在 turn/start 取——第一条 assistant/message 到达时第一步的积分已经花掉了。
   * 插件在轮次中途挂载时没有 turn/start，基线保持 null，那一轮如实显示「—」。
   * 子代理会话共用同一个上游累计，跳过，否则会把主轮次已花的积分从差值里抹掉。
   */
  async function rebaseCredits() {
    await pollCredits();
    if (!credits.available || !Number.isFinite(credits.total)) return;
    credits.baseline = credits.total;
    // 立刻落盘：中途重挂载/重启时不会把这一轮已经花掉的积分算到下一轮头上。
    persistCredits();
    log('credits baseline', credits.baseline);
  }

  /** 把积分相关的内存状态写回 state 并落盘（今日基线由 rollCreditsDay 维护）。 */
  function persistCredits() {
    lastCreditsPersist = Date.now();
    state.credits = {
      turn: credits.turn,
      total: credits.total,
      baseline: credits.baseline,
      day: credits.day,
      todayStart: credits.todayStart,
      committed: credits.committed,
      seen: credits.seen,
      proc: credits.proc,
      today: creditsToday(),
    };
    saveState(state);
  }

  /**
   * 「今日积分」= 当前上游累计 − 北京时间当日第一次读到的累计。
   * 与人民币的「今日」同口径（自然日、跨重启保留、含子代理）。
   * 上游累计回落（重启或换账号）说明基数变了，重置当日基线，否则会算出负数。
   */
  function rollCreditsDay() {
    if (!credits.available || !Number.isFinite(credits.total)) return false;
    const before = credits.day + '|' + credits.todayStart + '|' + credits.committed;
    const next = creditsRollOf(credits, state.credits, Date.now());
    if (!next) return false;
    credits.day = next.day;
    credits.todayStart = next.todayStart;
    credits.committed = next.committed;
    credits.seen = next.seen;
    return before !== credits.day + '|' + credits.todayStart + '|' + credits.committed;
  }

  function creditsToday() {
    return creditsTodayOf(credits, state.credits, Date.now());
  }

  function addToday(amount, ts) {
    const next = todayAfter(state, amount, ts);
    state.todayDay = next.todayDay;
    state.todayAmount = next.todayAmount;
  }

  /**
   * 今日人民币：从内存 history 派生求和，而不是读 `state.todayAmount`。
   *
   * `state.todayAmount` 仍然照写（addToday 保留）：老版本状态文件里有这个字段，
   * 留着才不会在回滚版本时读到一个空值；但它已经不是展示口径了。
   */
  function currentTodayAmount() {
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
    return todayFromHistory(records, Date.now());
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
            const settled = { ...known, partial: false };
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
        // 日志里没有积分读数，如实留空；不编 0，也不冒充实测值。
        creditsTurn: null,
        creditsVer: CREDITS_VER,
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
      // 积分「本轮」只在主会话定格时才有值；子代理并入所属主轮，所以这里留空。
      creditsTurn: null,
      // 版本标记：带它才说明 creditsTurn 是「本进程内实测」，可以跨重启保留。
      creditsVer: CREDITS_VER,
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

  function onSessionEvent(session, event) {
    const sid = session && session.id;
    if (!sid || !event) return;
    const type = event.type;
    const data = event.data || {};
    if (type === 'turn/start') {
      // 记下「这一轮起跑时插件在场」：定格时据此判断记录是否为残段（见 finalizeTurn）。
      const startTurn = num(data.turn, null);
      if (startTurn !== null) starts.add(sid + '#' + startTurn);
      if (!isSubagent(session, sid)) void rebaseCredits();
      return;
    }
    if (type === 'assistant/message') {
      const usage = data.usage;
      if (!usage || typeof usage !== 'object') return;
      const turn = num(data.turn, null);
      if (turn === null) return;
      const source = (data.message && data.message.source) || {};
      const model = source.model || null;
      const provider = source.provider || null;
      const ts = num(event.time, Date.now());
      const amount = costOf(usage, model, cfg, ts);
      if (amount === null) return;
      const tokens =
        num(usage.inputTokens, 0) + num(usage.cacheReadTokens, 0) + num(usage.outputTokens, 0);
      let agg = aggs.get(sid);
      if (!agg || agg.turn !== turn) {
        agg = { turn, amount: 0, tokens: 0, model, provider, ts };
        aggs.set(sid, agg);
      }
      agg.amount += amount;
      agg.tokens += tokens;
      agg.ts = ts;
      if (model) agg.model = model;
      if (provider) agg.provider = provider;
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
    const record = scoped ? recordFor(sessionId, turn) : state.last;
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
    const today = cfg.showToday ? currentTodayAmount() : 0;
    const provider = record ? record.provider : null;
    // 只有 WorkBuddy 的轮次才用积分显示；其他 provider 仍按本地价格表算人民币。
    // 没有 provider 的记录（0.1.0 写入的旧磁盘记录）一律按人民币，不猜。
    // 这里只看 provider，不看 credits.available：否则一次积分轮询抖动就会把
    // 已经结算好的 WorkBuddy 行临时改回人民币，看起来像数据错乱。
    const useCredits = Boolean(record) && isWorkBuddy(provider);
    const creditsTurn = record && Number.isFinite(record.creditsTurn) ? record.creditsTurn : null;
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
      provider,
      ts: record ? record.ts : null,
      reason: record ? record.reason : null,
      todayUsage: cfg.showToday ? today : null,
      credits: {
        available: useCredits,
        // 本轮 = turn/start 基线到 turn/end 累计的差，只属于这一行自己的记录。
        turn: useCredits ? creditsTurn : null,
        // 今日 = 已结束进程计过的部分 + (当前上游累计 − 北京时间当日首次读数)。
        // 上游累计重启归零，所以不能只算后一项，否则重启后今日会缩水。
        // 这是全局口径，与该行是不是 WorkBuddy 轮次无关：否则普通轮次一问就把今日抹成 null。
        // 不在这里看 credits.available——读空的兜底在 creditsToday() 里做。
        today: cfg.showToday ? creditsToday() : null,
        last: useCredits && Number.isFinite(credits.last) ? credits.last : null,
        error: credits.error,
        // 只为诊断：上游累计（进程级、重启归零），与本轮 provider 无关。
        detected: credits.available,
        total: credits.total,
        baseline: credits.baseline,
        todayStart: credits.todayStart,
        committed: credits.committed,
        day: credits.day,
        origin: credits.origin,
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
        credits.origin = inner.webServer.getOrigin();
      } catch (error) {
        credits.origin = '';
        credits.error = 'origin: ' + String((error && error.message) || error);
      }
      if (!credits.origin) return;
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

export default { name: 'turn-cost-footer', apply };
