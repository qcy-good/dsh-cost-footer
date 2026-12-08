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

import {
  DEFAULT_CONFIG,
  normalizeConfig,
  priceFor,
  beijingParts,
  isPeak,
  costOf,
  creditsTodayOf,
  creditsRollOf,
  historyRecordOf,
  todayAfter,
} from './index.js';

let passed = 0;
const failures = [];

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

console.log('');
if (failures.length > 0) {
  console.log(`${failures.length} 条失败，${passed} 条通过：`);
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log(`全部通过（${passed} 条）。`);
