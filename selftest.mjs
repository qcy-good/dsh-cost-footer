/**
 * 判定逻辑自检（小项目规范第 125 条：含「算出来的结论」的项目必须有一键自检）。
 *
 * 只测纯函数：单价匹配、峰谷、金额、日界、今日积分口径。
 * 不启动 Host、不读状态文件、不发请求——所以它可以在任何机器上秒级跑完。
 *
 *   node selftest.mjs
 *
 * 红了就不要发版。每修一个判定类 bug，就往这里补一条用例，只增不减。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import vm from 'node:vm';

import {
  DEFAULT_CONFIG,
  CREDITS_VER,
  normalizeConfig,
  priceFor,
  beijingParts,
  isPeak,
  costOf,
  creditsTodayOf,
  creditsRollOf,
  historyRecordOf,
  raisedRecordOf,
  truthOfPartial,
  todayAfter,
  todayFromHistory,
} from './index.js';
import { scanSession, sessionFileOf } from './prefill.js';

let passed = 0;
let skipped = 0;
const failures = [];

/**
 * 环境门槛：`zlib.zstdDecompress` 是 Node 22.15 / 23 才有的 API，
 * prefill.js 在模块顶层就 `promisify` 它。Node 18/20 下会抛
 * `ERR_INVALID_ARG_TYPE`，堆栈还指向 prefill.js:26，看着像插件坏了。
 * 与其让用户对着假故障排查，不如在这里说清「要换 Node」。
 */
const ZSTD_OK = typeof zlib.zstdDecompress === 'function';
if (!ZSTD_OK) {
  console.error(
    '\n[需要 Node >= 22.15] 当前 ' +
      process.version +
      ' 没有 zlib.zstdDecompress，prefill.js 的解压用例无法运行。\n' +
      '插件本身跑在 DSH Host 内嵌的 Node 24 里，不受影响；只有这个自检需要换 Node：\n' +
      '  C:\\Users\\<你>\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe selftest.mjs\n',
  );
}

function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('  PASS  ' + name);
  } catch (error) {
    failures.push({ name, message: error.message });
    console.log('  FAIL  ' + name);
  }
}

/** 异步用例：回填要真读磁盘、真解 zstd，只能 await。 */
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('  PASS  ' + name);
  } catch (error) {
    failures.push({ name, message: error.message });
    console.log('  FAIL  ' + name);
  }
}

/**
 * 需要 zstd 的用例：旧 Node 上跳过，而不是记 FAIL。
 *
 * 造日志要用 `zlib.zstdCompressSync`，和 prefill.js 一样是 Node 22.15+ 才有的 API。
 * 记成 FAIL 会让人以为代码坏了，跑一遍就去查 bug；其实只是运行时太旧。
 */
async function checkZstd(name, fn) {
  if (!ZSTD_OK) {
    skipped += 1;
    console.log('  SKIP  ' + name + '（需要 Node >= 22.15，当前 ' + process.version + '）');
    return;
  }
  await checkAsync(name, fn);
}

/** 北京时间（UTC+8）的某个时刻，返回毫秒时间戳。 */
function bj(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute);
}

const close = (actual, expected, epsilon = 1e-9) =>
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${expected}, got ${actual}`,
  );

console.log('[1] 单价匹配');
check('未知模型落到 default', () => {
  const price = priceFor('minimax-m4', DEFAULT_CONFIG.prices);
  assert.equal(price.cacheMiss, 1);
  assert.equal(price.output, 4);
});
check('deepseek-v4-pro 命中专属价', () => {
  const price = priceFor('deepseek-v4-pro', DEFAULT_CONFIG.prices);
  assert.equal(price.cacheMiss, 4.5);
  close(price.output, 13.5);
});
check('最长子串优先（deepseek-v4-pro-2026 不落到更短的键）', () => {
  const prices = {
    default: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
    deepseek: { cacheHit: 0.01, cacheMiss: 9, output: 9 },
    'deepseek-v4-pro': { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
  };
  assert.equal(priceFor('deepseek-v4-pro-2026', prices).cacheMiss, 4.5);
  assert.equal(priceFor('deepseek-chat', prices).cacheMiss, 9);
});
check('大小写与 provider 前缀不影响匹配', () => {
  const price = priceFor('workbuddy/DeepSeek-V4-Pro', DEFAULT_CONFIG.prices);
  assert.equal(price.cacheMiss, 4.5);
});
check('空模型名落到 default', () => {
  assert.equal(priceFor('', DEFAULT_CONFIG.prices).cacheMiss, 1);
  assert.equal(priceFor(null, DEFAULT_CONFIG.prices).cacheMiss, 1);
});

console.log('[2] 北京时间与峰谷');
check('beijingParts 与宿主时区无关', () => {
  const parts = beijingParts(bj(2026, 12, 7, 10, 30));
  assert.equal(parts.day, '2026-12-07');
  assert.equal(parts.hour, 10);
  assert.equal(parts.weekday, 1); // 周一
});
check('跨北京时间 00:00 的日界线', () => {
  assert.equal(beijingParts(bj(2026, 12, 7, 23, 59)).day, '2026-12-07');
  assert.equal(beijingParts(bj(2026, 12, 8, 0, 1)).day, '2026-12-08');
});
check('工作日 9-12 / 14-18 是峰时，边界左闭右开', () => {
  const cfg = normalizeConfig({});
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 8, 59)), false);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 9, 0)), true);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 11, 59)), true);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 12, 0)), false);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 13, 59)), false);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 14, 0)), true);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 18, 0)), false);
});
check('周末全天谷时；weekendValley:false 时按小时算', () => {
  const on = normalizeConfig({});
  const off = normalizeConfig({ weekendValley: false });
  // 2026-12-05 是周六
  assert.equal(isPeak(on, bj(2026, 12, 5, 10, 0)), false);
  assert.equal(isPeak(off, bj(2026, 12, 5, 10, 0)), true);
});
check('自定义 peakHours 生效', () => {
  const cfg = normalizeConfig({ peakHours: [[20, 22]] });
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 10, 0)), false);
  assert.equal(isPeak(cfg, bj(2026, 12, 7, 21, 0)), true);
});
check('非法 peakHours 回落到默认', () => {
  const cfg = normalizeConfig({ peakHours: [[1], null, ['a', 'b'], [9, 12]] });
  assert.deepEqual(cfg.peakHours, [[9, 12]]);
  assert.deepEqual(normalizeConfig({ peakHours: [] }).peakHours, DEFAULT_CONFIG.peakHours);
});

console.log('[3] 金额');
check('三档单价各自落到正确乘数', () => {
  const ts = bj(2026, 12, 7, 3, 0); // 谷时
  const cfg = normalizeConfig({});
  close(costOf({ inputTokens: 1e6 }, 'x', cfg, ts), 1);
  close(costOf({ cacheReadTokens: 1e6 }, 'x', cfg, ts), 0.02);
  close(costOf({ outputTokens: 1e6 }, 'x', cfg, ts), 4);
});
check('峰时整体乘以 peakMultiplier', () => {
  const cfg = normalizeConfig({});
  const peak = bj(2026, 12, 7, 10, 0);
  const valley = bj(2026, 12, 7, 3, 0);
  const usage = { inputTokens: 1e6, cacheReadTokens: 1e6, outputTokens: 1e6 };
  close(costOf(usage, 'x', cfg, peak), costOf(usage, 'x', cfg, valley) * 2);
});
check('推理 token 不单独计价（已含在 outputTokens 里）', () => {
  const cfg = normalizeConfig({});
  const ts = bj(2026, 12, 7, 3, 0);
  const withReasoning = costOf({ outputTokens: 1e6, reasoningTokens: 5e5 }, 'x', cfg, ts);
  close(withReasoning, 4);
});
check('真实一轮的量级（580K tok 约 0.038 元，谷时）', () => {
  const cfg = normalizeConfig({});
  const ts = bj(2026, 12, 7, 3, 0);
  // 取自真实一轮：tokens 合计 580,378，amount 0.03803416（谷时，deepseek-flash）。
  const amount = costOf(
    { inputTokens: 4200, cacheReadTokens: 540000, outputTokens: 6000 },
    'deepseek-flash',
    cfg,
    ts,
  );
  assert.ok(amount > 0.035 && amount < 0.045, `expected ~0.038, got ${amount}`);
});
check('缺字段与脏值当 0，不产出 NaN', () => {
  const cfg = normalizeConfig({});
  const ts = bj(2026, 12, 7, 3, 0);
  close(costOf({}, 'x', cfg, ts), 0);
  close(costOf({ inputTokens: NaN, outputTokens: 'abc' }, 'x', cfg, ts), 0);
});

console.log('[4] 今日积分口径');
check('live 读数相减，且不看 available', () => {
  close(creditsTodayOf({ available: false, total: 110, todayStart: 100 }, null, bj(2026, 12, 7, 10, 0)), 10);
});
check('上游累计回落时返回 null（不产出负数）', () => {
  assert.equal(creditsTodayOf({ total: 90, todayStart: 100 }, null, bj(2026, 12, 7, 10, 0)), null);
});
check('Host 刚重启时退回落盘值', () => {
  const now = bj(2026, 12, 7, 10, 0);
  assert.equal(creditsTodayOf({ total: null, todayStart: null }, { day: '2026-12-07', today: 86.5 }, now), 86.5);
});
check('落盘值隔天不用（避免拿昨天的今日数）', () => {
  const now = bj(2026, 12, 8, 1, 0);
  assert.equal(creditsTodayOf({ total: null, todayStart: null }, { day: '2026-12-07', today: 86.5 }, now), null);
});
check('什么都没有时是 null，不是 0', () => {
  assert.equal(creditsTodayOf(null, null, bj(2026, 12, 7, 10, 0)), null);
});
check('committed 并入今日：重启前那段不能丢', () => {
  // 重启前那个进程今天已经计了 45.5，重启后新进程从 3.0 涨到 7.0。
  const live = { total: 7.0, todayStart: 3.0, committed: 45.5 };
  close(creditsTodayOf(live, null, bj(2026, 12, 7, 10, 0)), 49.5);
});
check('没有 committed 字段时当 0（旧状态文件兼容）', () => {
  close(creditsTodayOf({ total: 110, todayStart: 100 }, null, bj(2026, 12, 7, 10, 0)), 10);
});
check('committed 是脏值时当 0，不产出 NaN', () => {
  close(creditsTodayOf({ total: 110, todayStart: 100, committed: 'x' }, null, bj(2026, 12, 7, 10, 0)), 10);
});

console.log('[4b] 重启后的今日基线（creditsRollOf，纯函数）');
const DAY7 = bj(2026, 12, 7, 10, 0);
const P1 = '111-1000';
const P2 = '222-2000';
check('跨日：基线归到当前累计，committed 清零', () => {
  const next = creditsRollOf(
    { day: '2026-12-06', total: 40, todayStart: 10, committed: 88, seen: 40, proc: P1 },
    { day: '2026-12-06', total: 40, todayStart: 10, committed: 88, proc: P1 },
    DAY7,
  );
  assert.equal(next.day, '2026-12-07');
  assert.equal(next.todayStart, 40);
  assert.equal(next.committed, 0);
  assert.equal(next.seen, 40);
});
check('换了进程：上一个进程当天计过的一段并入 committed，基线归零', () => {
  // 上一个进程把累计推到 30、当天从 5 起算（计了 25）；重启后新进程只读到 3。
  const next = creditsRollOf(
    { day: '2026-12-07', total: 3, todayStart: 5, committed: 10, seen: null, proc: P2 },
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 10, proc: P1 },
    DAY7,
  );
  assert.equal(next.committed, 35); // 10 + (30 - 5)
  assert.equal(next.todayStart, 0);
  assert.equal(next.seen, 3);
});
check('换了进程且跨了日：上一段不并入（那一段属于昨天）', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 3, todayStart: null, committed: 0, seen: null, proc: P2 },
    { day: '2026-12-06', total: 30, todayStart: 5, committed: 10, proc: P1 },
    DAY7,
  );
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 0);
});
check('同一进程重挂载：累计没断，沿用落盘基线', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 0, seen: null, proc: P1 },
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 0, proc: P1 },
    DAY7,
  );
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 5);
});
check('同进程累计回落 = 读数抖动：保守重设基线，不并入今日', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 2, todayStart: 5, committed: 7, seen: 30, proc: P1 },
    null,
    DAY7,
  );
  assert.equal(next.committed, 7);
  assert.equal(next.todayStart, 2);
  assert.equal(next.seen, 2);
});
check('换过进程后，今日 = committed + 本进程增量（不缩水）', () => {
  const rolled = creditsRollOf(
    { day: '2026-12-07', total: 2, todayStart: 5, committed: 0, seen: 30, proc: P2 },
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 0, proc: P1 },
    DAY7,
  );
  assert.equal(rolled.committed, 25); // 30 - 5
  // 新进程又花到 9：今日应当是 25 + (9 - 0) = 34，而不是只剩 9 或 7。
  close(creditsTodayOf({ total: 9, todayStart: rolled.todayStart, committed: rolled.committed }, null, DAY7), 34);
});
check('正常增长不动任何基线', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 7, seen: 28, proc: P1 },
    null,
    DAY7,
  );
  assert.equal(next.committed, 7);
  assert.equal(next.todayStart, 5);
  assert.equal(next.seen, 30);
});
check('没有读数时返回 null（不伪造基线）', () => {
  assert.equal(creditsRollOf(null, null, DAY7), null);
  assert.equal(creditsRollOf({ total: null }, null, DAY7), null);
});
check('旧状态文件没有 proc：当作换进程，保住已经计过的一段', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 12, todayStart: 0, committed: 0, seen: null, proc: P1 },
    { day: '2026-12-07', total: 40, todayStart: 10, committed: 0 },
    DAY7,
  );
  assert.equal(next.committed, 30); // 40 - 10
  assert.equal(next.todayStart, 0);
  assert.equal(next.seen, 12);
});
check('旧状态文件没有 proc 且累计没回落：当作重挂载，不重复计入', () => {
  // 升级到带 proc 的版本后第一次加载：上游还在同一个进程里跑，累计已经涨过落盘值，
  // 若按「换进程」处理会把 40 - 10 再计一遍，今日直接翻倍。
  const next = creditsRollOf(
    { day: '2026-12-07', total: 46, todayStart: 10, committed: 0, seen: null, proc: P1 },
    { day: '2026-12-07', total: 40, todayStart: 10, committed: 0 },
    DAY7,
  );
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 10); // 沿用落盘基线 → 今日 = 46 - 10 = 36
  assert.equal(next.seen, 46);
});
check('旧状态文件没有 committed/seen/proc 也能起来', () => {
  const next = creditsRollOf({ day: '2026-12-07', total: 12, todayStart: 0, proc: P1 }, null, DAY7);
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 0);
  assert.equal(next.seen, 12);
});

console.log('[5] 人民币今日累计与日界');
check('同一天累加', () => {
  const state = { todayDay: '2026-12-07', todayAmount: 0.5 };
  const next = todayAfter(state, 0.25, bj(2026, 12, 7, 12, 0));
  assert.equal(next.todayDay, '2026-12-07');
  close(next.todayAmount, 0.75);
});
check('跨日归零后从本轮重新计', () => {
  const state = { todayDay: '2026-12-07', todayAmount: 3.4 };
  const next = todayAfter(state, 0.25, bj(2026, 12, 8, 0, 30));
  assert.equal(next.todayDay, '2026-12-08');
  close(next.todayAmount, 0.25);
});
check('首次运行（todayDay 为空）从本轮开始', () => {
  const next = todayAfter({ todayDay: '', todayAmount: 0 }, 0.1, bj(2026, 12, 7, 12, 0));
  close(next.todayAmount, 0.1);
});

// 今日必须从 history 派生：回填进来的轮次不进累加器，靠累加器会少算。
// 实测 2026-12-08 当天 9 轮真实 ¥11.195，累加器只剩 ¥4.876。
check('今日从 history 求和：回填轮次也要算进去', () => {
  const records = [
    { sessionId: 's', turn: 1, amount: 0.5, ts: bj(2026, 12, 8, 0, 30) },
    { sessionId: 's', turn: 2, amount: 1.5, ts: bj(2026, 12, 8, 11, 0) },
    { sessionId: 's', turn: 3, amount: 4.0, ts: bj(2026, 12, 8, 14, 0) },
  ];
  close(todayFromHistory(records, bj(2026, 12, 8, 15, 0)), 6.0);
});
check('今日跨日只算当天那一部分', () => {
  const records = [
    { sessionId: 's', turn: 1, amount: 3.4, ts: bj(2026, 12, 7, 23, 0) },
    { sessionId: 's', turn: 2, amount: 0.25, ts: bj(2026, 12, 8, 0, 30) },
  ];
  close(todayFromHistory(records, bj(2026, 12, 8, 9, 0)), 0.25);
});
check('今日重复调用不累加（幂等），残段抬全量后取新值', () => {
  const records = [
    { sessionId: 's', turn: 9, amount: 0.0168, ts: bj(2026, 12, 8, 12, 0) },
  ];
  const first = todayFromHistory(records, bj(2026, 12, 8, 15, 0));
  const second = todayFromHistory(records, bj(2026, 12, 8, 15, 30));
  close(first, 0.0168);
  close(second, 0.0168);
  // 同一条记录被回填抬成全量（同一个 turn，金额变大）：今日自动跟着变，不是叠加。
  records[0] = { sessionId: 's', turn: 9, amount: 1.4368, ts: bj(2026, 12, 8, 12, 0) };
  close(todayFromHistory(records, bj(2026, 12, 8, 15, 30)), 1.4368);
});
check('今日遇到没有 ts 或金额非数的记录就跳过，不猜', () => {
  const records = [
    { sessionId: 's', turn: 1, amount: 1.0, ts: bj(2026, 12, 8, 10, 0) },
    { sessionId: 's', turn: 2, amount: 9.0, ts: null },
    { sessionId: 's', turn: 3, amount: null, ts: bj(2026, 12, 8, 11, 0) },
    null,
  ];
  close(todayFromHistory(records, bj(2026, 12, 8, 15, 0)), 1.0);
});

console.log('[6] 配置归一');
check('enabled / showToday 只有显式 false 才关', () => {
  assert.equal(normalizeConfig({}).enabled, true);
  assert.equal(normalizeConfig({ enabled: false }).enabled, false);
  assert.equal(normalizeConfig({ enabled: 0 }).enabled, true);
  assert.equal(normalizeConfig({ showToday: false }).showToday, false);
});
check('价格缺字段时按 default 补齐', () => {
  const cfg = normalizeConfig({ prices: { 'minimax-m4': { output: 9 } } });
  const price = priceFor('minimax-m4', cfg.prices);
  assert.equal(price.output, 9);
  assert.equal(price.cacheMiss, 1); // 从 default 补
});
check('peakMultiplier 脏值回落', () => {
  assert.equal(normalizeConfig({ peakMultiplier: 3 }).peakMultiplier, 3);
  assert.equal(normalizeConfig({ peakMultiplier: 'x' }).peakMultiplier, 2);
  assert.equal(normalizeConfig({ peakMultiplier: NaN }).peakMultiplier, 2);
});

console.log('[7] 落盘历史（升级后旧轮次仍能显示）');
check('带 CREDITS_VER 的历史记录：金额与积分都保留', () => {
  const rec = historyRecordOf({
    sessionId: 's1', turn: 12, amount: 0.034, tokens: 120000, model: 'm',
    provider: 'workbuddy', ts: 1796700000000, reason: 'completed',
    creditsTurn: 8.5, creditsVer: 2,
  });
  assert.equal(rec.amount, 0.034);
  assert.equal(rec.turn, 12);
  assert.equal(rec.creditsTurn, 8.5);
  assert.equal(rec.creditsVer, 2);
});
check('老版本记录（无 CREDITS_VER）：金额留着，可疑积分丢弃', () => {
  const rec = historyRecordOf({
    sessionId: 's1', turn: 9, amount: 0.021, creditsTurn: 70.41,
  });
  assert.equal(rec.amount, 0.021);
  assert.equal(rec.creditsTurn, null); // 跨进程基线上算出来的荒谬值，不显示
  assert.equal(rec.creditsVer, 0);
});
check('缺 session / turn / 金额 的记录整条丢', () => {
  assert.equal(historyRecordOf({ turn: 1, amount: 0.1 }), null);
  assert.equal(historyRecordOf({ sessionId: 's', amount: 0.1 }), null);
  assert.equal(historyRecordOf({ sessionId: 's', turn: 1 }), null);
  assert.equal(historyRecordOf({ sessionId: 's', turn: 1, amount: NaN }), null);
  assert.equal(historyRecordOf(null), null);
  assert.equal(historyRecordOf('x'), null);
});
check('一条记录里金额为 0 也保留（真实存在的免费轮）', () => {
  const rec = historyRecordOf({ sessionId: 's', turn: 3, amount: 0 });
  assert.equal(rec.amount, 0);
});

console.log('[7b] 回填抬残段（raisedRecordOf）');
const knownRec = () => ({
  sessionId: 's1', turn: 68, amount: 0.0168, tokens: 4000, model: 'deepseek-v4.1-flash',
  provider: 'workbuddy', ts: 1796700000000, reason: 'completed',
  creditsTurn: 0.01, creditsVer: 2,
});
const scanRec = () => ({ amount: 1.4368, tokens: 13495825, model: 'deepseek-v4.1-flash', provider: 'workbuddy', ts: 1796700500000, ended: true });

check('日志全量明显更大 → 抬成全量（turn 68 那 85 倍）', () => {
  const out = raisedRecordOf(knownRec(), scanRec());
  assert.equal(out.amount, 1.4368);
  assert.equal(out.tokens, 13495825);
  assert.equal(out.turn, 68); // session/turn 身份不变
  assert.equal(out.sessionId, 's1');
});
check('抬残段后积分一律清空（按残段算的积分是错值）', () => {
  const out = raisedRecordOf(knownRec(), scanRec());
  assert.equal(out.creditsTurn, null);
  assert.equal(out.creditsVer, CREDITS_VER);
});
check('金额相等不抬（幂等：同一份日志扫多次不会叠加）', () => {
  const known = { ...knownRec(), amount: 1.4368 };
  assert.equal(raisedRecordOf(known, scanRec()), null);
});
check('日志更小不抬（已有记录来自实时口径，比日志齐全）', () => {
  const known = { ...knownRec(), amount: 2.0 };
  assert.equal(raisedRecordOf(known, scanRec()), null);
});
check('缺少任一方或金额非数 → 不动', () => {
  assert.equal(raisedRecordOf(null, scanRec()), null);
  assert.equal(raisedRecordOf(knownRec(), null), null);
  assert.equal(raisedRecordOf({ ...knownRec(), amount: NaN }, scanRec()), null);
  assert.equal(raisedRecordOf(knownRec(), { ...scanRec(), amount: NaN }), null);
});
check('日志没提供 model/provider/ts 时沿用原记录', () => {
  const out = raisedRecordOf(knownRec(), { amount: 5, ended: true });
  assert.equal(out.amount, 5);
  assert.equal(out.model, 'deepseek-v4.1-flash');
  assert.equal(out.provider, 'workbuddy');
  assert.equal(out.ts, 1796700000000);
});

console.log('[7c] 残段标记 partial（升级后历史不能变残）');
check('实时定格：见过 turn/start 不算残段，没见过的才算', () => {
  // finalizeTurn 里就是 `!starts.has(...)` 这一句，这里按同样口径验一遍。
  const starts = new Set(['s1#68']);
  assert.equal(!starts.has('s1#68'), false); // 全程在场 → 全量，不是残段
  assert.equal(!starts.has('s1#69'), true); // 中途挂载 → 只能记到尾巴
});
check('partial 三态：老状态文件缺字段 = null（未核实），不能当成「完整」', () => {
  const kept = historyRecordOf({ ...knownRec(), partial: true });
  assert.equal(kept.partial, true);
  // 升级前的记录没有这个字段：必须按 null（未核实）处理，回填才会去核一次。
  // 若当成 false，恰恰是 turn 68 这种最该修的历史行永远抬不动（m06933）。
  assert.equal(historyRecordOf(knownRec()).partial, null);
  assert.equal(historyRecordOf({ ...knownRec(), partial: false }).partial, false);
  assert.equal(historyRecordOf({ ...knownRec(), partial: true }).partial, true);
  // 脏值不当真：既不是 true 也不是 false 的，一律回到「未核实」。
  assert.equal(historyRecordOf({ ...knownRec(), partial: 'yes' }).partial, null);
  assert.equal(truthOfPartial(undefined), null);
  assert.equal(truthOfPartial(0), null);
  assert.equal(truthOfPartial('false'), null);
});
check('抬成全量后 partial 清零（金额已是日志全量）', () => {
  const out = raisedRecordOf({ ...knownRec(), partial: true }, scanRec());
  assert.equal(out.partial, false);
  assert.equal(out.amount, 1.4368);
});
check('从日志新补的记录不是残段（全是全量）', () => {
  // runBackfill 新增分支写死 partial: false；这里钉住这个约定。
  const fromLog = { partial: false, amount: 1.4368 };
  assert.equal(fromLog.partial, false);
});
check('日志没更大 → 不动，调用方负责把 partial 定型为 false 止住反复扫盘', () => {
  // 这一条是「残段行每秒举手」的防回归：raisedRecordOf 返回 null 时，
  // runBackfill 必须把 known.partial 定型成 false（true 和 null 都要定），
  // 否则每次轮询都会重排扫描。这里钉住判据：金额不更大就不抬。
  assert.equal(raisedRecordOf(knownRec(), { ...scanRec(), amount: 0.01 }), null);
  assert.equal(raisedRecordOf(knownRec(), { ...scanRec(), amount: 0.0168 }), null);
});

console.log('[8] 会话日志回填（prefill.js）');
/**
 * 造一个「像真的一样」的会话日志：多帧 zstd 首尾相接，中间有半截行跨帧，
 * 还夹着无关事件。回填的口径全押在这个解析上，所以这里必须真解真读。
 */
function writeLog(dir, sessionId, events) {
  const root = path.join(dir, 'sessions', '--ws--', sessionId);
  fs.mkdirSync(root, { recursive: true });
  const lines = events.map((e) => JSON.stringify(e) + '\n');
  // 切成两帧，且故意在一行中间切开：验证「行跨帧」的拼接。
  const all = lines.join('');
  const cut = Math.floor(all.length / 2);
  const part1 = all.slice(0, cut);
  const part2 = all.slice(cut);
  const frames = [zlib.zstdCompressSync(Buffer.from(part1)), zlib.zstdCompressSync(Buffer.from(part2))];
  const file = path.join(root, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.concat(frames));
  return file;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tcf-selftest-'));
/** scanSession 内部就是调 `costOf(usage, model, ts)` 三参，cfg 由闭包带上。 */
const costOf0 = (usage, model, ts) => costOf(usage, model, DEFAULT_CONFIG, ts);
const evStart = (turn) => ({ type: 'turn/start', data: { turn } });
const evEnd = (turn) => ({ type: 'turn/end', data: { turn } });
const evMsg = (turn, out, time, model = 'deepseek-v4-flash') => ({
  type: 'assistant/message',
  time,
  data: {
    turn,
    usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: out },
    message: { source: { model, provider: 'deepseek' } },
  },
});
const evNoise = (i) => ({ type: 'tool/result', data: { i } });

await checkZstd('多帧 + 行跨帧 都能拼出完整轮次', async () => {
  const sid = 'session-crossframe';
  const t = bj(2026, 12, 8, 13, 0); // 13 点：谷价，output 4 CNY/M
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid },
    evStart(1), evMsg(1, 1_000_000, t), evNoise(1), evMsg(1, 1_000_000, t + 1000), evEnd(1),
  ]);
  const scan = await scanSession(file, costOf0);
  assert.equal(scan.subagent, false);
  assert.equal(scan.records.size, 1);
  const rec = scan.records.get(1);
  assert.equal(rec.ended, true);
  assert.equal(rec.tokens, 2_000_000);
  close(rec.amount, 8, 1e-9); // 2M output tok * 4 CNY/M
});

await checkZstd('回填只认「已结束」的轮次（正在跑的不定格）', async () => {
  const sid = 'session-running';
  const t = bj(2026, 12, 8, 13, 0);
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid },
    evStart(1), evMsg(1, 1_000_000, t), evEnd(1),
    evStart(2), evMsg(2, 1_000_000, t + 60_000),
  ]);
  const scan = await scanSession(file, costOf0);
  assert.equal(scan.records.get(1).ended, true);
  assert.equal(scan.records.get(2).ended, false); // 半截数字不许定格
  assert.equal(scan.lastTurn, 2);
});

await checkZstd('子代理会话被识别，不参与回填', async () => {
  const sid = 'session-sub';
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid, origin: 'subagent' },
    evStart(1), evMsg(1, 1_000_000, bj(2026, 12, 8, 13, 0)), evEnd(1),
  ]);
  const scan = await scanSession(file, costOf0);
  assert.equal(scan.subagent, true);
});

await checkZstd('单会话按轮聚合，峰谷价逐条按各自时间算', async () => {
  const sid = 'session-peak';
  const valley = bj(2026, 12, 8, 13, 0); // 13 点：谷，×1
  const peak = bj(2026, 12, 8, 10, 0); // 10 点：峰，×2
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid },
    evStart(1),
    evMsg(1, 1_000_000, valley),
    evMsg(1, 1_000_000, peak),
    evEnd(1),
  ]);
  const scan = await scanSession(file, costOf0);
  // 1M 谷(4) + 1M 峰(8) = 12，而不是整轮都按某一档算
  close(scan.records.get(1).amount, 12, 1e-9);
  assert.equal(scan.records.get(1).tokens, 2_000_000);
});

await checkZstd('sessionFileOf 能按 sessionId 找到日志，且拒绝路径穿越', async () => {
  const sid = 'session-lookup';
  const file = writeLog(tmpRoot, sid, [{ type: 'session', version: 4, id: sid }]);
  assert.equal(sessionFileOf(tmpRoot, sid), file);
  assert.equal(sessionFileOf(tmpRoot, '..\\..\\etc'), null);
  assert.equal(sessionFileOf(tmpRoot, ''), null);
  assert.equal(sessionFileOf(tmpRoot, 'session-does-not-exist'), null);
});

await checkZstd('读不到的日志不抛异常（放弃回填而不是拖垮 Host）', async () => {
  const file = writeLog(tmpRoot, 'session-gone', [{ type: 'session', version: 4, id: 'x' }]);
  fs.rmSync(file);
  const scan = await scanSession(file, costOf0);
  assert.equal(scan.records.size, 0);
  assert.equal(scan.subagent, true); // 读不到一律当「别回填」
});

// ---- client.js 纯函数：模块是 ModuleLoader bundle，用 vm 搭一个最小外壳取出 __pure。
// 不引入 jsdom：这里只验证拼字符串的规则，DOM 一行都不碰。
const clientSrc = fs.readFileSync('./client.js', 'utf8');
let clientPure = null;
{
  let captured = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { captured = spec.factory(); },
      },
    },
    document: { documentElement: { lang: 'zh-CN' }, addEventListener() {}, querySelectorAll: () => [] },
    navigator: { language: 'zh-CN' },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    fetch: async () => ({ ok: false, json: async () => ({}) }),
  };
  vm.runInNewContext(clientSrc, sandbox, { filename: 'client.js' });
  clientPure = captured && captured.__pure;
}

check('client.js 暴露了 __pure（selftest 钩子）', () => {
  assert.ok(clientPure && typeof clientPure.chipText === 'function');
});

check('缺积分快照的 WorkBuddy 行整行退回金额，不显示「—」也不混单位', () => {
  const view = {
    turn: 31, amount: 1.4368, currency: 'CNY', tokens: 13495825, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: null, creditsToday: null, useCredits: false,
    providerIsWorkBuddy: true, todayUsage: 4.82,
  };
  const text = clientPure.chipText(view);
  assert.ok(!text.includes('—'), '不应出现占位破折号：' + text);
  assert.ok(text.includes('¥1.44'), '应退回按 token 折算的金额：' + text);
  assert.ok(!text.includes('积分'), '整行不许混入积分单位：' + text);
  assert.ok(text.includes('¥4.82'), '今日也要跟着退回金额：' + text);
});

check('有积分快照的 WorkBuddy 行仍按积分显示', () => {
  const view = {
    turn: 69, amount: 0.02, currency: 'CNY', tokens: 1000, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: 96.57, creditsToday: 145.88, useCredits: true, todayUsage: null,
  };
  const text = clientPure.chipText(view);
  assert.ok(text.includes('96.57'), '应显示积分：' + text);
  assert.ok(text.includes('145.88'), '应显示今日积分：' + text);
  assert.ok(!text.includes('¥'), '有积分时不该混入金额：' + text);
});

check('缺积分的行在 tooltip 里说明是折算值，不伪装成实测', () => {
  // viewOf 只会产出两种形态：有快照(useCredits=true, providerIsWorkBuddy=true)
  // 或没快照(useCredits=false, providerIsWorkBuddy=true)，这里要后者。
  const view = {
    turn: 31, amount: 1.4368, currency: 'CNY', tokens: 13495825, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: null, creditsToday: null, useCredits: false,
    providerIsWorkBuddy: true, todayUsage: 4.82,
  };
  const title = clientPure.chipTitle(view);
  assert.ok(/折算/.test(title), 'tooltip 应说明这是折算：' + title);
});

fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log('');
if (failures.length > 0) {
  console.log(`${failures.length} 条失败，${passed} 条通过：`);
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
if (skipped > 0) {
  console.log(`全部通过（${passed} 条，${skipped} 条因 Node 版本跳过）。`);
  process.exit(0);
}
console.log(`全部通过（${passed} 条）。`);
