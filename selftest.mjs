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

console.log('');
if (failures.length > 0) {
  console.log(`${failures.length} 条失败，${passed} 条通过：`);
  for (const f of failures) console.log(`  - ${f.name}: ${f.message}`);
  process.exit(1);
}
console.log(`全部通过（${passed} 条）。`);
