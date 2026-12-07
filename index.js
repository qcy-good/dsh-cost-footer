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
const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
};

/** CNY per million tokens, valley price. Peak = valley * peakMultiplier. */
const DEFAULT_CONFIG = {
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
  debug: false,
};

function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function str(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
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

function normalizeConfig(raw) {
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
    debug: src.debug === true,
  };
}

/** Longest matching model-id substring wins; `default` is the fallback. */
function priceFor(model, prices) {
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
function beijingParts(ts) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return {
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    weekday: d.getUTCDay(),
  };
}

function isPeak(cfg, ts) {
  const { hour, weekday } = beijingParts(ts);
  if (cfg.weekendValley && (weekday === 0 || weekday === 6)) return false;
  return cfg.peakHours.some(([from, to]) => hour >= from && hour < to);
}

function costOf(usage, model, cfg, ts) {
  const price = priceFor(model, cfg.prices);
  if (!price) return null;
  const factor = isPeak(cfg, ts) ? cfg.peakMultiplier : 1;
  const hit = (num(usage.cacheReadTokens, 0) / 1e6) * price.cacheHit * factor;
  const miss = (num(usage.inputTokens, 0) / 1e6) * price.cacheMiss * factor;
  const out = (num(usage.outputTokens, 0) / 1e6) * price.output * factor;
  const amount = hit + miss + out;
  return Number.isFinite(amount) ? amount : null;
}

function emptyState() {
  return { seq: 0, last: null, todayDay: '', todayAmount: 0, credits: null };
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
        };
      }
      state.todayDay = str(raw.todayDay, '');
      state.todayAmount = num(raw.todayAmount, 0);
      if (raw.credits && typeof raw.credits === 'object') {
        state.credits = {
          turn: num(raw.credits.turn, null),
          session: num(raw.credits.session, null),
          baseline: num(raw.credits.baseline, null),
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
  /** sessionId -> last completed Turn (per session, so a background session cannot hijack another) */
  const lastBySession = new Map();
  /** Subagent sessions: their Turns are real spend but must never drive the visible footer. */
  const subagentSessions = new Set();
  /**
   * WorkBuddy 积分。`turnCredits` 是上游按「实际扣费」给出的累计值（倍率已由上游乘好），
   * 只存在于本机 Host 进程内存里：重启即归零、按 region 而不是按 session 统计，
   * 子代理的消耗也记在同一个累加器里。所以「本轮」只能在 turn/end 时取两次读数的差。
   */
  const credits = {
    available: false,
    total: null,
    baseline: state.credits && Number.isFinite(state.credits.baseline) ? state.credits.baseline : null,
    turn: state.credits ? state.credits.turn : null,
    last: null,
    error: '',
    origin: '',
  };
  /**
   * 上一轮是否由 WorkBuddy 结算。on-disk 记录里 provider 可能在插件中途挂载时还没写，
   * 用这个标志兜底，避免挂载后的第一轮还按人民币显示。
   */
  let lastTurnWasWorkBuddy = false;
  const log = (...args) => {
    if (cfg.debug) console.log('[turn-cost-footer]', ...args);
  };
  /**
   * 磁盘上的旧记录（0.1.0 写入）没有 provider 字段。重启后要等下一轮结束才补上，
   * 所以用内存里最近一次看到的 provider 兜底；其他情况一律以记录为准。
   */
  let lastSeenProvider = null;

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

  /** turn/end 时先补读一次再定格，避免每秒轮询的相位差漏掉最后一小步。 */
  async function freezeCredits() {
    await pollCredits();
    if (!credits.available || !Number.isFinite(credits.total)) return;
    if (Number.isFinite(credits.baseline)) {
      const delta = credits.total - credits.baseline;
      credits.turn = delta >= 0 ? delta : null;
    }
    credits.baseline = credits.total;
    state.credits = { turn: credits.turn, session: credits.total, baseline: credits.baseline };
    saveState(state);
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
    state.credits = { turn: credits.turn, session: credits.total, baseline: credits.baseline };
    saveState(state);
    log('credits baseline', credits.baseline);
  }

  function addToday(amount, ts) {
    const day = beijingParts(ts).day;
    if (state.todayDay !== day) {
      state.todayDay = day;
      state.todayAmount = 0;
    }
    state.todayAmount += amount;
  }

  function finalizeTurn(sessionId, reason, subagent) {
    const agg = aggs.get(sessionId);
    if (!agg) return;
    aggs.delete(sessionId);
    const record = {
      sessionId,
      turn: agg.turn,
      amount: agg.amount,
      tokens: agg.tokens,
      model: agg.model,
      provider: agg.provider,
      ts: agg.ts,
      reason: (reason && reason.kind) || null,
    };
    lastBySession.set(sessionId, record);
    addToday(record.amount, record.ts);
    lastTurnWasWorkBuddy = isWorkBuddy(record.provider);
    // 子代理的消耗记在同一个上游累加器里，所以不单独定格——它会并入所属主轮的差值。
    if (!subagent) void freezeCredits();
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
      if (provider) lastSeenProvider = provider;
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
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      sessionId = url.searchParams.get('session') || '';
    } catch {
      sessionId = '';
    }
    const record = (sessionId && lastBySession.get(sessionId)) || state.last;
    const today =
      state.todayDay === beijingParts(Date.now()).day ? state.todayAmount : 0;
    const provider = (record && record.provider) || lastSeenProvider || null;
    // 只有 WorkBuddy 的轮次才用积分显示；其他 provider 仍按本地价格表算人民币。
    // provider 为 null 时（磁盘旧记录、插件中途挂载）用上一轮的结算标志兜底。
    const useCredits =
      (provider ? isWorkBuddy(provider) : lastTurnWasWorkBuddy) && credits.available;
    return {
      ok: true,
      seq: state.seq,
      enabled: cfg.enabled,
      showToday: cfg.showToday,
      currency: cfg.currency,
      turn: record ? record.turn : null,
      amount: record ? record.amount : null,
      tokens: record ? record.tokens : null,
      model: record ? record.model : null,
      provider,
      ts: record ? record.ts : null,
      todayUsage: cfg.showToday ? today : null,
      credits: {
        available: useCredits,
        // 本轮 = 两次 turn/end 之间的累计差；未登录/首轮无基线时为 null。
        turn: useCredits && Number.isFinite(credits.turn) ? credits.turn : null,
        // 「本次会话」= 本机 Host 进程内上游累计，重启即归零。
        session: useCredits && Number.isFinite(credits.total) ? credits.total : null,
        last: useCredits && Number.isFinite(credits.last) ? credits.last : null,
        error: credits.error,
        // 只为诊断：本机是否有 WorkBuddy 的积分读数（与本轮 provider 无关）。
        detected: credits.available,
        baseline: credits.baseline,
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
        lastBySession.delete(session.id);
        subagentSessions.delete(session.id);
      }
    });
    log('route ready', ROUTE_PATH, 'enabled=' + cfg.enabled);
  });
}

export default { name: 'turn-cost-footer', apply };
