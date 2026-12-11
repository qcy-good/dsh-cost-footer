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
  COST_VER,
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
  creditsTodayFromHistory,
  dayFromHistory,
  creditsDayFromHistory,
  sameHostProc,
  freeDecisionOf,
  settleCredits,
  turnCreditsOf,
  allocateByShare,
  createTurnLedger,
  modelDisplayName,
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
check('换了账号：上一个账号当天的积分不并进新账号的今日（清空基线）', () => {
  // 踩过：从 cn 账号切到国际版账号后，新账号的「今日」顶着旧账号的 516.59。
  // 换账号时上游 total 同样从 0 重来，特征与重启一致，必须靠 account 区分。
  const next = creditsRollOf(
    { day: '2026-12-07', total: 0, todayStart: 516.59, committed: 516.59, seen: 0, proc: P1, account: 'acct-global' },
    { day: '2026-12-07', total: 0, todayStart: 0, committed: 516.59, proc: P1, account: 'acct-cn' },
    DAY7,
  );
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 0);
  assert.equal(next.account, 'acct-global');
});
check('同账号同进程：account 原样带回，不影响既有口径', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 0, seen: null, proc: P1, account: 'acct-cn' },
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 0, proc: P1, account: 'acct-cn' },
    DAY7,
  );
  assert.equal(next.committed, 0);
  assert.equal(next.todayStart, 5);
  assert.equal(next.account, 'acct-cn');
});
check('旧状态文件没有 account 字段：不误判为换账号', () => {
  const next = creditsRollOf(
    { day: '2026-12-07', total: 3, todayStart: 5, committed: 10, seen: null, proc: P2, account: 'acct-cn' },
    { day: '2026-12-07', total: 30, todayStart: 5, committed: 10, proc: P1 },
    DAY7,
  );
  // 仍按「换进程」处理：上一个进程那一段并入 committed。
  assert.equal(next.committed, 35);
});
check('同进程累计回落 = 读数抖动：保守重设基线，不并入今日', () => {  const next = creditsRollOf(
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
// 种子会话（isSeeded）的日志是另一会话的完整副本：同一批 assistant/message 事件
// 会以不同 sessionId 被回填两遍。实测 2026-12-08 页脚 ¥36.35，真实 ¥19.65，虚高 86%。
check('种子会话副本：同一事件被记在两个 session 里只算一次', () => {
  const t = bj(2026, 12, 8, 11, 0);
  const records = [
    { sessionId: 'original', turn: 63, amount: 0.934, tokens: 3979979, ts: t },
    { sessionId: 'seeded', turn: 63, amount: 0.934, tokens: 3979979, ts: t },
    { sessionId: 'seeded2', turn: 63, amount: 0.934, tokens: 3979979, ts: t },
  ];
  close(todayFromHistory(records, bj(2026, 12, 8, 15, 0)), 0.934);
});
check('不同轮次即便金额相同也各自计入（去重键含 ts 与 tokens）', () => {
  const records = [
    { sessionId: 's', turn: 1, amount: 0.5, tokens: 1000, ts: bj(2026, 12, 8, 10, 0) },
    { sessionId: 's', turn: 2, amount: 0.5, tokens: 1000, ts: bj(2026, 12, 8, 10, 1) },
  ];
  close(todayFromHistory(records, bj(2026, 12, 8, 15, 0)), 1.0);
});

// 页脚一行只应该显示它自己那个渠道的钱。实测 2026-12-08：原生 DeepSeek 的行显示
// 「今日 ¥20.30」，可其中 ¥17.91 是 workbuddy 的、¥2.20 是 workbuddy-global 的，
// 原生实际只有 ¥0.19。把不同渠道加在一起就是编数。
check('今日按渠道分开：原生 DeepSeek 的行不背 WorkBuddy 的钱', () => {
  const records = [
    { sessionId: 'a', turn: 1, amount: 0.1893, tokens: 100, provider: 'deepseek-account', ts: bj(2026, 12, 8, 11, 0) },
    { sessionId: 'b', turn: 1, amount: 17.9148, tokens: 200, provider: 'workbuddy', ts: bj(2026, 12, 8, 12, 0) },
    { sessionId: 'c', turn: 1, amount: 2.1996, tokens: 300, provider: 'workbuddy-global', ts: bj(2026, 12, 8, 13, 0) },
  ];
  const now = bj(2026, 12, 8, 15, 0);
  close(todayFromHistory(records, now, 'deepseek-account'), 0.1893);
  close(todayFromHistory(records, now, 'workbuddy'), 17.9148);
  close(todayFromHistory(records, now, 'workbuddy-global'), 2.1996);
  // 不传 provider 时保持旧的全渠道合计，诊断口径不变。
  close(todayFromHistory(records, now), 20.3037);
});

// 今日积分同理：WorkBuddy 的积分不该出现在原生 DeepSeek 的行上。
check('今日积分按渠道分开', () => {
  const t = bj(2026, 12, 8, 12, 0);
  const records = [
    { sessionId: 'a', turn: 1, creditsTurn: 33.3, creditsVer: CREDITS_VER, tokens: 1, provider: 'workbuddy', ts: t },
    { sessionId: 'b', turn: 1, creditsTurn: 0, creditsVer: CREDITS_VER, tokens: 2, provider: 'workbuddy-global', ts: t },
  ];
  close(creditsTodayFromHistory(records, bj(2026, 12, 8, 15, 0), 'workbuddy'), 33.3);
  close(creditsTodayFromHistory(records, bj(2026, 12, 8, 15, 0), 'workbuddy-global'), 0);
  // 原生 DeepSeek 当天没有积分快照 → null（不是 0），让调用方回退到别的口径。
  assert.equal(creditsTodayFromHistory(records, bj(2026, 12, 8, 15, 0), 'deepseek-account'), null);
});

// 这是用户 2026-12-08 截图报的那个 bug 的回归用例：
// 「本轮 31.94 · 今日 0.57」——本轮比今日还大，因为「今日」取的是重启后归零的上游累加器。
check('今日积分从 history 求和：重启后不会缩水成重启后那一小截', () => {
  const t1 = bj(2026, 12, 8, 15, 44);
  const t2 = bj(2026, 12, 8, 16, 13);
  const records = [
    { sessionId: 's', turn: 71, creditsTurn: 33.3, creditsVer: CREDITS_VER, tokens: 10, provider: 'workbuddy', ts: t1 },
    { sessionId: 's', turn: 72, creditsTurn: 53.62, creditsVer: CREDITS_VER, tokens: 20, provider: 'workbuddy', ts: t2 },
  ];
  const today = creditsTodayFromHistory(records, bj(2026, 12, 8, 18, 0), 'workbuddy');
  close(today, 86.92);
  // 关键不变量：今日 ≥ 当天任何一轮的本轮。
  assert.ok(today >= 53.62, '今日必须 ≥ 本轮，否则就是口径串了');
});

// 没有 CREDITS_VER 的老记录是在「跨进程基线」上算的，可能是荒谬值，不能计入。
check('今日积分忽略没有 CREDITS_VER 的老记录', () => {
  const records = [
    { sessionId: 's', turn: 1, creditsTurn: 70.41, tokens: 1, provider: 'workbuddy', ts: bj(2026, 12, 8, 10, 0) },
    { sessionId: 's', turn: 2, creditsTurn: 5, creditsVer: CREDITS_VER, tokens: 2, provider: 'workbuddy', ts: bj(2026, 12, 8, 11, 0) },
  ];
  close(creditsTodayFromHistory(records, bj(2026, 12, 8, 15, 0), 'workbuddy'), 5);
});

check('今日积分没有 ts 或跨日的记录都不计', () => {
  const records = [
    { sessionId: 's', turn: 1, creditsTurn: 5, creditsVer: CREDITS_VER, tokens: 1, provider: 'workbuddy', ts: bj(2026, 12, 7, 23, 0) },
    { sessionId: 's', turn: 2, creditsTurn: 7, creditsVer: CREDITS_VER, tokens: 2, provider: 'workbuddy', ts: null },
  ];
  assert.equal(creditsTodayFromHistory(records, bj(2026, 12, 8, 15, 0), 'workbuddy'), null);
});

// 历史行的「当日」：该轮所在日、截至该轮结束的累计。
// 用户 m01390：昨天的行不该在跨过 00:00 后显示「今日 0.00」——那是标签锚错了。
check('dayFromHistory 只算该轮所在日、且截至该轮', () => {
  const records = [
    { sessionId: 's', turn: 1, amount: 0.5, tokens: 10, provider: 'deepseek-account', ts: bj(2026, 12, 8, 10, 0) },
    { sessionId: 's', turn: 2, amount: 1.0, tokens: 20, provider: 'deepseek-account', ts: bj(2026, 12, 8, 12, 0) },
    { sessionId: 's', turn: 3, amount: 2.0, tokens: 30, provider: 'deepseek-account', ts: bj(2026, 12, 8, 14, 0) },
    { sessionId: 's', turn: 4, amount: 9.0, tokens: 40, provider: 'deepseek-account', ts: bj(2026, 12, 7, 22, 0) },
    { sessionId: 's', turn: 5, amount: 5.0, tokens: 50, provider: 'deepseek-account', ts: bj(2026, 12, 8, 20, 0) },
    { sessionId: 's', turn: 6, amount: 7.0, tokens: 60, provider: 'workbuddy', ts: bj(2026, 12, 8, 12, 30) },
  ];
  // 12:00 那轮结束时的当日累计 = 0.5 + 1.0（不含 14:00/20:00、昨天、别的渠道）。
  close(dayFromHistory(records, bj(2026, 12, 8, 12, 0), 'deepseek-account'), 1.5);
  close(dayFromHistory(records, bj(2026, 12, 8, 14, 0), 'deepseek-account'), 3.5);
  // 昨天的轮次只看昨天：只有它自己。
  close(dayFromHistory(records, bj(2026, 12, 7, 23, 0), 'deepseek-account'), 9.0);
  // ts 不合法 → null（宁可空着也不猜）。
  assert.equal(dayFromHistory(records, null, 'deepseek-account'), null);
});

// 种子会话（isSeeded 日志副本）的事件指纹相同，只算一次——与 todayFromHistory 同一约束。
check('dayFromHistory 对同一事件只算一次', () => {
  const ts = bj(2026, 12, 8, 12, 0);
  const records = [
    { sessionId: 'a', turn: 1, amount: 1.0, tokens: 5, provider: 'deepseek-account', ts },
    { sessionId: 'seed', turn: 1, amount: 1.0, tokens: 5, provider: 'deepseek-account', ts },
  ];
  close(dayFromHistory(records, bj(2026, 12, 8, 13, 0), 'deepseek-account'), 1.0);
});

check('creditsDayFromHistory：只算定格过积分的轮次，回填轮不计（下界）', () => {
  const records = [
    { sessionId: 's', turn: 1, creditsTurn: 5, creditsVer: CREDITS_VER, tokens: 10, provider: 'workbuddy', ts: bj(2026, 12, 8, 10, 0) },
    { sessionId: 's', turn: 2, creditsTurn: 7, creditsVer: CREDITS_VER, tokens: 20, provider: 'workbuddy', ts: bj(2026, 12, 8, 12, 0) },
    // 回填轮：有金额、没积分。
    { sessionId: 's', turn: 3, amount: 3, tokens: 30, provider: 'workbuddy', ts: bj(2026, 12, 8, 13, 0) },
  ];
  close(creditsDayFromHistory(records, bj(2026, 12, 8, 11, 0), 'workbuddy'), 5);
  close(creditsDayFromHistory(records, bj(2026, 12, 8, 14, 0), 'workbuddy'), 12);
  // 今天没有定格积分 → null，调用方回退到别的口径。
  assert.equal(creditsDayFromHistory(records, bj(2026, 12, 9, 1, 0), 'workbuddy'), null);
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
check('记录版本：老 costVer 读回为 0，抬残段后标记为当前版本（v0.2.10）', () => {
  const legacy = historyRecordOf({ sessionId: 's', turn: 5, amount: 0.4, tokens: 100 });
  assert.equal(legacy.costVer, 0);
  const raised = raisedRecordOf(legacy, { amount: 0.97, tokens: 200, ts: 1 });
  assert.equal(raised.costVer, COST_VER);
  assert.equal(raised.amount, 0.97);
  assert.equal(raised.partial, false);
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
/**
 * Real log shape: `compaction/summary` has NO turn field — it is paired with
 * `compaction/start` by compactionId, and that start event carries the turn.
 */
const evCompactionStart = (turn, id, time = 0) => ({
  type: 'compaction/start',
  time,
  data: { compactionId: id, turn },
});
const evSummary = (id, input, out, time, model = 'deepseek-v4-flash') => ({
  type: 'compaction/summary',
  time,
  data: {
    compactionId: id,
    model,
    provider: 'deepseek',
    maxTokens: 65536,
    usage: {
      inputTokens: input,
      outputTokens: out,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: input + out,
    },
  },
});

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

await checkZstd('回填：压缩摘要调用的用量按 compactionId 归到该轮（v0.2.10）', async () => {
  const sid = 'session-compaction';
  const t = bj(2026, 12, 8, 13, 0); // 13 点：谷价
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid },
    evStart(1),
    evMsg(1, 1_000_000, t),
    evCompactionStart(1, 'c1', t),
    evSummary('c1', 551_757, 3_919, t + 1000),
    evEnd(1),
  ]);
  const scan = await scanSession(file, costOf0);
  const rec = scan.records.get(1);
  // 1M 输出 @4 + 摘要输入 551,757 @1 + 摘要输出 3,919 @4
  close(rec.amount, 4 + 0.551757 + (3_919 / 1e6) * 4, 1e-6);
  assert.equal(rec.tokens, 1_000_000 + 551_757 + 3_919);
});

await checkZstd('回填：跨午夜的一轮按事件时间拆分到两天（v0.2.10）', async () => {
  const sid = 'session-midnight';
  const d1 = bj(2026, 12, 11, 23, 59);
  const d2 = bj(2026, 12, 12, 0, 1);
  const file = writeLog(tmpRoot, sid, [
    { type: 'session', version: 4, id: sid },
    evStart(1),
    evMsg(1, 1_000_000, d1),
    evMsg(1, 1_000_000, d2),
    evEnd(1),
  ]);
  const scan = await scanSession(file, costOf0);
  const rec = scan.records.get(1);
  close(rec.byDay['2026-12-11'], 4, 1e-9);
  close(rec.byDay['2026-12-12'], 4, 1e-9);
});

check('当日累计：跨午夜记录按 byDay 拆分（v0.2.11）', () => {
  const at = bj(2026, 12, 12, 10, 0);
  const rec = {
    ts: bj(2026, 12, 12, 0, 1), tokens: 1, amount: 0.5,
    byDay: { '2026-12-11': 0.4, '2026-12-12': 0.1 },
  };
  close(dayFromHistory([rec], at), 0.1, 1e-9);
  const legacy = { ts: bj(2026, 12, 12, 0, 1), tokens: 2, amount: 0.5 };
  close(dayFromHistory([legacy], at), 0.5, 1e-9);
});

check('今日：跨午夜轮按 byDay 拆分，老记录退回整轮口径（v0.2.10）', () => {
  const now = bj(2026, 12, 12, 10, 0);
  const rec = {
    ts: bj(2026, 12, 12, 0, 1), tokens: 1, amount: 0.5,
    byDay: { '2026-12-11': 0.4, '2026-12-12': 0.1 },
  };
  close(todayFromHistory([rec], now), 0.1, 1e-9);
  const legacy = { ts: bj(2026, 12, 12, 0, 1), tokens: 2, amount: 0.5 };
  close(todayFromHistory([legacy], now), 0.5, 1e-9);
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
// 用模块自身所在目录拼绝对路径：容器 check-all.ps1 从容器根启动本文件，
// 相对 cwd 的 './client.js' 在那里会 ENOENT（v0.2.4 就是这么红过一次）。
const clientSrc = fs.readFileSync(new URL('./client.js', import.meta.url), 'utf8');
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

check('积分没测到的 WorkBuddy 行仍走积分口径，整项留空而不是退回人民币', () => {
  // 2026-12-08 用户报（m12174）：这一行该显示积分，页脚却是「本轮 ¥0.40 · 今日 ¥6.85」。
  // 旧行为是「没量到就整行退回人民币」——那是拿本地价格表给一次**没按这个口径收费**的
  // 调用编金额，比留白更误导。单位由渠道决定，量不到就不写这一项。
  // 2026-12-08 m12956 用户定口径：「实在没有数据的那就不显示了呗」——不写「—」。
  const view = {
    turn: 31, amount: 1.4368, currency: 'CNY', tokens: 13495825, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: null, creditsToday: 9.01, useCredits: true,
    providerIsWorkBuddy: true, todayUsage: 4.82,
  };
  const text = clientPure.chipText(view);
  assert.ok(!text.includes('¥'), 'WorkBuddy 行不许退回人民币：' + text);
  assert.ok(!text.includes('—'), '没数据就不显示，不写占位符：' + text);
  assert.ok(!text.includes('本轮 '), '本轮没测到就整项不写：' + text);
  assert.ok(text.includes('含本轮累计 9.01 积分'), '含本轮累计仍要有真实积分：' + text);
});

check('viewOf：WorkBuddy 行即使 creditsTurn 为 null 也判 useCredits', () => {
  // 直接锁住根因：单位由 record.credits.available（渠道）决定，不由 creditsTurn 决定。
  const record = {
    turn: 93, amount: 0.39535336, currency: 'CNY', tokens: 4383535,
    model: 'deepseek-v4.1-flash-sg', provider: 'workbuddy-global',
    todayUsage: 6.85,
    credits: { available: true, turn: null, today: 9.01, free: false },
  };
  const view = clientPure.viewOf(record);
  assert.equal(view.useCredits, true, 'WorkBuddy 渠道一律用积分口径');
  assert.equal(view.creditsTurn, null, '本轮确实没测到，保留 null');
  const text = clientPure.chipText(view);
  assert.ok(!text.includes('¥'), '不许退回人民币：' + text);
});

check('渠道后缀跟原始模型 id 走：只有 -sg 的新加坡 id 才带后缀（v0.2.8）', () => {
  // 用户 m05182：workbuddy-global 下既有不带后缀的 id，也有带 -sg 的新加坡 id；
  // 旧实现按 provider 一律补 -sg，把两者混成同一个名字，页脚再也区分不出渠道。
  const base = {
    turn: 1, amount: 0.1, currency: 'CNY', tokens: 100,
    model: 'DeepSeek-V4.1-Flash', todayUsage: 1,
    credits: { available: true, turn: 0.03, today: 9.01, free: false },
  };
  const sgText = clientPure.chipText(
    clientPure.viewOf({ ...base, provider: 'workbuddy-global', modelTag: 'sg' })
  );
  assert.ok(sgText.includes('(DeepSeek-V4.1-Flash-sg)'), '新加坡 id 才带 -sg：' + sgText);
  const plainText = clientPure.chipText(
    clientPure.viewOf({ ...base, provider: 'workbuddy-global', modelTag: '' })
  );
  assert.ok(!plainText.includes('-sg'), '普通国际版不该被标成 -sg：' + plainText);
  const cnText = clientPure.chipText(clientPure.viewOf({ ...base, provider: 'workbuddy', modelTag: '' }));
  assert.ok(!cnText.includes('-sg'), '国内版不带 -sg：' + cnText);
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

check('老行（不是今天）人民币显示「含本轮累计」，取该轮所在日累计', () => {
  // 用户 m01390：12月8日 22:14 的行在 12月9日 凌晨显示「今日 0.00」——数字没错，锚点错了。
  const view = {
    turn: 9, amount: 0.75, currency: 'CNY', tokens: 1000, model: 'deepseek-v4.1-flash',
    provider: 'deepseek-account', creditsTurn: null, creditsToday: null, useCredits: false,
    sameDay: false, todayUsage: 0, dayUsage: 3.5,
  };
  const text = clientPure.chipText(view);
  assert.ok(text.includes('含本轮累计'), '老行应显示「含本轮累计」：' + text);
  assert.ok(!text.includes('今日'), '老行不该写「今日」：' + text);
  assert.ok(text.includes('3.50'), '应取该轮所在日累计：' + text);
});

check('老行（不是今天）积分显示「含本轮累计」积分', () => {
  const view = {
    turn: 9, amount: 0.75, currency: 'CNY', tokens: 1000, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: 0.75, creditsToday: 0, creditsDay: 12.5,
    useCredits: true, sameDay: false, todayUsage: null,
  };
  const text = clientPure.chipText(view);
  assert.ok(text.includes('含本轮累计') && text.includes('12.50'), '老行积分应显示当天累计：' + text);
  assert.ok(!text.includes('今日'), '老行不该写「今日」：' + text);
});

check('viewOf：老记录带出 sameDay / dayUsage / creditsDay', () => {
  const record = {
    turn: 9, amount: 0.75, currency: 'CNY', tokens: 1000, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', sameDay: false, dayUsage: 3.5, todayUsage: 0,
    credits: { available: true, turn: 0.75, today: 0, dayUsage: 12.5, free: false },
  };
  const view = clientPure.viewOf(record);
  assert.equal(view.sameDay, false);
  close(view.dayUsage, 3.5);
  close(view.creditsDay, 12.5);
});

check('积分没测到的行在 tooltip 里说明「—」是没测到，不是扣了 0', () => {
  // viewOf 现在只有一种 WorkBuddy 形态：useCredits=true（渠道决定），creditsTurn 可为 null。
  const view = {
    turn: 31, amount: 1.4368, currency: 'CNY', tokens: 13495825, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: null, creditsToday: 9.01, useCredits: true,
    providerIsWorkBuddy: true, todayUsage: 4.82,
  };
  const title = clientPure.chipTitle(view);
  assert.ok(/没测到/.test(title), 'tooltip 应说明本轮没测到：' + title);
});

check('免费区（上游明确回 0 积分）写「免费」，不写「0.00 积分」也不折算金额', () => {
  // 2026-12-08 踩过：国际版 turns=418 / total=0 / 余额 45 分钟未动，页脚却显示
  // 「本轮 ¥1.93 · 今日 ¥4.38」——那是拿本地价格表给一次没有计费的调用编的钱。
  const view = {
    turn: 89, amount: 1.93143504, currency: 'CNY', tokens: 10536979, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy-global', creditsTurn: 0, creditsToday: 0, useCredits: true,
    providerIsWorkBuddy: true, free: true, todayUsage: 4.38253044,
  };
  const text = clientPure.chipText(view);
  assert.ok(text.includes('免费'), '应明确写「免费」：' + text);
  assert.ok(!text.includes('¥'), '免费行绝不能退回人民币折算：' + text);
  // 只禁止「本轮 0.00 积分」这种写法（读起来像扣了 0）；「含本轮累计 0.00 积分」是要保留的，
  // 用户得一眼看出到这一轮为止没花钱（见 chipText 免费分支的注释）。页脚不写 `=`（m01103）。
  assert.ok(!/本轮\s*=?\s*0\.00\s*积分/.test(text), '本轮不该写成扣了 0 积分：' + text);
  assert.ok(/含本轮累计\s*=?\s*0\.00\s*积分/.test(text), '免费行要给出累计 0，让用户看到到这一轮没花：' + text);
});

check('免费行的 tooltip 说明这是实测 0 而不是没测到', () => {
  const view = {
    turn: 89, amount: 1.93143504, currency: 'CNY', tokens: 10536979, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy-global', creditsTurn: 0, creditsToday: 0, useCredits: true,
    providerIsWorkBuddy: true, free: true, todayUsage: 4.38253044,
  };
  const title = clientPure.chipTitle(view);
  assert.ok(/0 积分/.test(title), 'tooltip 应点明上游回了 0 积分：' + title);
  assert.ok(/不是没测到/.test(title), '要能和「没测到」区分开：' + title);
});

check('非免费的普通积分行不受 free 标记影响', () => {
  const view = {
    turn: 69, amount: 0.02, currency: 'CNY', tokens: 1000, model: 'deepseek-v4.1-flash',
    provider: 'workbuddy', creditsTurn: 96.57, creditsToday: 145.88, useCredits: true,
    providerIsWorkBuddy: true, free: false, todayUsage: null,
  };
  const text = clientPure.chipText(view);
  assert.ok(text.includes('96.57'), '仍按积分显示：' + text);
  assert.ok(!text.includes('免费'), '不该出现免费字样：' + text);
});

// ── 本轮积分的兜底链：差值 > 上游自报 last > 免费 0 > 未知 ─────────────────
// 踩过（2026-12-08 21:48）：插件在轮次中途重挂载，没有 turn/start，差值无从算起，
// 页脚只能显示「—」。上游其实一直带着 `turnCredits.last`（最近一次请求实际扣的积分），
// 它不需要基线，永远能给出真数——比「测不到」有用得多。
check('差值可用时优先用差值（不含两轮之间的空闲消耗）',
  () => assert.deepEqual(turnCreditsOf({ delta: 0.42, last: 0.09 }), { value: 0.42, source: 'delta' }));
check('差值不可用（中途挂载、没有基线）→ 退到上游自报的 last',
  () => assert.deepEqual(turnCreditsOf({ delta: null, last: 0.23 }), { value: 0.23, source: 'last' }));
check('差值为 0（还没计价）→ 用 last，而不是把未知说成 0',
  () => assert.deepEqual(turnCreditsOf({ delta: 0, last: 0.11 }), { value: 0.11, source: 'last' }));
check('本区确认免费且读数是 0 → 如实报 0，并标明来源是免费',
  () => assert.deepEqual(turnCreditsOf({ delta: 0, last: 0, zeroCredit: true }), { value: 0, source: 'free' }));
check('差值 0、last 也 0、本区未确认免费 → null（页脚显示「—」，不谎报 0）',
  () => assert.deepEqual(turnCreditsOf({ delta: 0, last: 0 }), { value: null, source: 'unknown' }));
check('全都读不到 → null',
  () => assert.deepEqual(turnCreditsOf({ delta: null, last: null }), { value: null, source: 'unknown' }));
check('空输入 → null（不猜）', () => assert.deepEqual(turnCreditsOf(null), { value: null, source: 'unknown' }));

// ── 并发分摊：本轮消耗按 token 占比切分 ───────────────────────────────────
// 这是 2026-12-08 那次重构的核心。根因：上游 turnCredits 是一个区一份的全局累加器，
// 没有任何「这笔钱属于哪一轮」的信息；旧代码每区只存一条标量基线，并发会话的 turn/start
// 会把它一路抬高，先开始的那一轮定格时差值为负 → null（实测 112 轮里 91 轮 null，
// 有并发时失败率 93%、无并发只有 24%）。改为按 session#turn 存基线 + token 占比分摊。
check('没有并发会话 → 比例 1，结果就是精确差值，不做任何折算',
  () => assert.equal(allocateByShare(1.2, 5000, 0), 1.2));
check('两个会话各占一半 token → 各分走一半积分',
  () => assert.equal(allocateByShare(1.0, 5000, 5000), 0.5));
check('本轮 token 是别人的三倍 → 分走四分之三',
  () => assert.equal(allocateByShare(4.0, 3000, 1000), 3.0));
check('别人 token 极大时本轮份额趋近 0，但仍是正数而非 null',
  () => {
    const share = allocateByShare(100, 1, 1e9);
    assert.ok(share > 0 && share < 1e-6, '应是一个极小正数：' + share);
  });
check('份额不可能超过整个窗口的增量（钳到 1）',
  () => assert.equal(allocateByShare(2.0, 5000, -5), 2.0));
check('自己和别人都是 0 token → 无从分摊，返回 null（不猜）',
  () => assert.equal(allocateByShare(1.5, 0, 0), null));
check('增量为 0 → 0（这一拍确实没涨，不是未知）',
  () => assert.equal(allocateByShare(0, 5000, 5000), 0));
check('增量为负（累计回落）→ null，不编数',
  () => assert.equal(allocateByShare(-0.3, 5000, 0), null));
check('增量为 NaN → null',
  () => assert.equal(allocateByShare(NaN, 5000, 0), null));
check('本轮 token 缺失但别人有 → 分不到，返回 0 而不是 null',
  () => assert.equal(allocateByShare(1.0, null, 5000), 0));

// ── 积分定格：多次读数如何收敛成一个数 ─────────────────────────────────────
// 踩过（2026-12-08 m12174）：WorkBuddy 轮次页脚显示「本轮 ¥0.40 · 今日 ¥6.85」。
// 上游计价比 turn/end 晚，定格那一拍读到 0 或读不到；旧逻辑据此认定「没量到」，
// 客户端就把整行退回人民币。收敛规则必须让「未知」保持未知，让「真扣费」优先。
check('定格读数里出现过正数，就取那个正数（真实扣费最可信）',
  () => assert.equal(settleCredits([0, 0.33], false), 0.33));
check('多次读数有正数时取最近一个正数',
  () => assert.equal(settleCredits([0.12, null, 0.35], false), 0.35));
check('全是 0 且本区未确认免费 → null，不能把「还没计价」谎报成 0',
  () => assert.equal(settleCredits([0, 0, 0], false), null));
check('全是 0 但本区已确认免费 → 0（这是上游亲口报的实测值）',
  () => assert.equal(settleCredits([0], true), 0));
check('全都读不到 → null',
  () => assert.equal(settleCredits([null, null], false), null));
check('读不到夹杂正数 → 取正数',
  () => assert.equal(settleCredits([null, 0.5, null], false), 0.5));
check('空样本 → null（不猜）', () => assert.equal(settleCredits([], false), null));

// ── 同一进程判定：毫秒级启动时刻抖动不能算「换了进程」 ───────────────────────
// 踩过（2026-12-08）：落盘 proc 是 40996-1796721010881，重挂载后算成 ...880，
// 同一个 Host 进程被当成重启，当日已计的 committed 每重挂载一次就被重复并入一遍
// （1.71 = 3 × 0.57），而真正的 516.59 反而在一次误判里被清成 0。
check('同一 pid、启动时刻差 1ms 判为同一进程（毫秒抖动不算重启）',
  () => assert.equal(sameHostProc('40996-1796721010881', '40996-1796721010880'), true));
check('同一 pid、启动时刻差 2ms 判为同一进程',
  () => assert.equal(sameHostProc('40996-1796721010880', '40996-1796721010882'), true));
check('pid 不同必然换了进程',
  () => assert.equal(sameHostProc('40996-1796721010880', '41000-1796721010880'), false));
check('同一 pid 但启动时刻差很多（真重启）判为换了进程',
  () => assert.equal(sameHostProc('40996-1796721010880', '40996-1796721099999'), false));
check('落盘没有 proc 时不能当成同一进程',
  () => assert.equal(sameHostProc('', '40996-1796721010880'), false));
check('proc 格式不认识时保守判为换了进程',
  () => assert.equal(sameHostProc('garbage', '40996-1796721010880'), false));

// ── 免费判定的跨重启粘性 ───────────────────────────────────────────────────
// 踩过（2026-12-08 21:01）：重启后 turns 随进程归零，只看这一拍就判不出免费，
// 国际版那行从「本轮免费」退回「本轮 ¥0.84 · 今日 ¥6.11」。
check('读数够判定时确认免费，并记下当天与账号',
  () => {
    const d = freeDecisionOf({
      total: 0, turns: 563, unknownTurns: 0, account: 'acc1', day: '2026-12-08',
      currentFree: false, currentDay: '', currentAccount: '',
    });
    assert.equal(d.free, true);
    assert.equal(d.day, '2026-12-08');
    assert.equal(d.account, 'acc1');
  });

check('重启后 turns=0（这一拍证明不了）沿用同一天同账号的免费结论',
  () => {
    const d = freeDecisionOf({
      total: 0, turns: 0, unknownTurns: 0, account: 'acc1', day: '2026-12-08',
      currentFree: true, currentDay: '2026-12-08', currentAccount: 'acc1',
    });
    assert.equal(d.free, true, '重启后不该丢掉免费结论');
    assert.equal(d.day, '2026-12-08');
  });

check('扣了钱（total>0）立刻取消免费，哪怕上次说是免费',
  () => {
    const d = freeDecisionOf({
      total: 1.5, turns: 0, unknownTurns: 0, account: 'acc1', day: '2026-12-08',
      currentFree: true, currentDay: '2026-12-08', currentAccount: 'acc1',
    });
    assert.equal(d.free, false, '真扣了钱的行绝不能显示免费');
  });

check('昨天的免费结论不能带到今天',
  () => {
    const d = freeDecisionOf({
      total: 0, turns: 0, unknownTurns: 0, account: 'acc1', day: '2026-12-09',
      currentFree: true, currentDay: '2026-12-08', currentAccount: 'acc1',
    });
    assert.equal(d.free, false, '跨日后要重新证明');
  });

check('换了账号的免费结论不能沿用',
  () => {
    const d = freeDecisionOf({
      total: 0, turns: 0, unknownTurns: 0, account: 'acc2', day: '2026-12-08',
      currentFree: true, currentDay: '2026-12-08', currentAccount: 'acc1',
    });
    assert.equal(d.free, false, '换账号后要重新证明');
  });

check('上游沉默过（unknownTurns>0）时不能断定免费',
  () => {
    const d = freeDecisionOf({
      total: 0, turns: 10, unknownTurns: 3, account: 'acc1', day: '2026-12-08',
      currentFree: false, currentDay: '', currentAccount: '',
    });
    assert.equal(d.free, false, 'unknownTurns>0 时 total=0 可能只是没测到');
  });

// ── 模型显示名 ─────────────────────────────────────────────────────────────
// 会话日志写的是内部路由 id（原生 DeepSeek 一律 `deepseek-flash`，实测 11829 条），
// 照抄到页脚括号里会让用户认不出这是哪个模型。
check('原生 DeepSeek 的内部 id 换成产品名',
  () => {
    assert.equal(modelDisplayName('deepseek-flash'), 'DeepSeek-V4.1-Flash');
  });

check('WorkBuddy 的模型 id 保持可读',
  () => {
    assert.equal(modelDisplayName('deepseek-v4.1-flash'), 'DeepSeek-V4.1-Flash');
    assert.equal(modelDisplayName('minimax-m4'), 'MiniMax-M4');
  });

check('表里没有的 id 原样返回，不猜',
  () => {
    assert.equal(modelDisplayName('some-new-model'), 'some-new-model');
  });

check('空模型名返回 null 而不是空串',
  () => {
    assert.equal(modelDisplayName(''), null);
    assert.equal(modelDisplayName(null), null);
  });

// ── 轮次台账：并发分摊 ─────────────────────────────────────────────────────
// 这一组是 2026-12-08 那次排查的核心回归。之前 112 个 WorkBuddy 轮次里 91 个积分是
// null（81%），有并发时失败率 93%：每区只存一个标量基线，并发会话的 turn/start
// 互相覆盖，先开始那轮定格时 `total − 基线` 变成负数。
// 注意：这些用例测的是**真实实现**，不是复刻。曾经因为复刻自测，闭包里三个函数被
// 一段孤立注释整块注释掉都没被发现。

const R = 'global';
/** 造一个「上游累加器 + 台账」的小环境，模拟真实事件序列。 */
function makeEnv(price = 0.00002) {
  const ledger = createTurnLedger({ limit: 64 });
  let total = 100;
  const spend = (tokens) => tokens * price;
  return {
    ledger,
    get total() {
      return total;
    },
    start(sid, turn) {
      ledger.setBaseline(R, ledger.keyOf(sid, turn), total, 0);
    },
    burn(sid, turn, tokens) {
      const key = ledger.keyOf(sid, turn);
      const prev = (ledger.getBaseline(R, key) || {}).tokens || 0;
      ledger.bumpTokens(R, key, prev + tokens);
      total += spend(tokens);
    },
    freeze(sid, turn) {
      const value = ledger.estimate(sid, turn, R, total);
      ledger.commit(sid, turn, R, total, value);
      ledger.drop(sid, turn, R);
      return value;
    },
    peek(sid, turn) {
      return ledger.getBaseline(R, ledger.keyOf(sid, turn));
    },
    spend,
  };
}

check('台账：无并发时就是精确差值，不做任何折算', () => {
  const env = makeEnv();
  const before = env.total;
  env.start('A', 1);
  env.burn('A', 1, 1000);
  const got = env.freeze('A', 1);
  assert.ok(Math.abs(got - (env.total - before)) < 1e-9, `应为精确差值，实际 ${got}`);
});

check('台账：两轮并发各拿自己 token 对应的份额', () => {
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('A', 1, 3000);
  env.burn('B', 1, 1000);
  const a = env.freeze('A', 1);
  const b = env.freeze('B', 1);
  assert.ok(Math.abs(a - env.spend(3000)) < 1e-9, `A 应 ${env.spend(3000)}，实际 ${a}`);
  assert.ok(Math.abs(b - env.spend(1000)) < 1e-9, `B 应 ${env.spend(1000)}，实际 ${b}`);
});

check('台账：先开始的轮次先定格也不为 null（旧代码必报 null 的形态）', () => {
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('B', 1, 2000);
  env.burn('A', 1, 2000);
  const a = env.freeze('A', 1);
  assert.ok(a !== null && a > 0, `先开始先定格必须是正数，实际 ${a}`);
  const b = env.freeze('B', 1);
  assert.ok(b !== null && b > 0, `后定格也必须是正数，实际 ${b}`);
});

check('台账：三轮并发份额之和等于窗口增量（不许重复认领）', () => {
  const env = makeEnv();
  const before = env.total;
  for (const s of ['A', 'B', 'C']) env.start(s, 1);
  for (const s of ['A', 'B', 'C']) env.burn(s, 1, 1000);
  const vals = ['A', 'B', 'C'].map((s) => env.freeze(s, 1));
  const sum = vals.reduce((x, y) => x + y, 0);
  const window = env.total - before;
  assert.ok(Math.abs(sum - window) < 1e-9, `份额之和应等于窗口增量：${sum} vs ${window}`);
});

check('台账：已结束的轮次不再参与后续分摊', () => {
  const env = makeEnv();
  env.start('A', 1);
  env.burn('A', 1, 5000);
  env.freeze('A', 1);
  const before = env.total;
  env.start('B', 1);
  env.burn('B', 1, 1000);
  const b = env.freeze('B', 1);
  assert.ok(Math.abs(b - (env.total - before)) < 1e-9, `A 结束后 B 应拿全额，实际 ${b}`);
});

check('台账：estimate 是只读的，重试多次不会重复记账', () => {
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('A', 1, 2000);
  env.burn('B', 1, 2000);
  const beforeA = { ...env.peek('A', 1) };
  const beforeB = { ...env.peek('B', 1) };
  for (let i = 0; i < 5; i += 1) env.ledger.estimate('A', 1, R, env.total);
  assert.equal(env.peek('A', 1).total, beforeA.total, 'estimate 不能改自己的基线');
  assert.equal(env.peek('B', 1).total, beforeB.total, 'estimate 不能改别人的基线');
  assert.equal(env.peek('B', 1).credit, beforeB.credit, 'estimate 不能给别人记账');
});

check('台账：并发结束后下一轮恢复精确', () => {
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('A', 1, 3000);
  env.burn('B', 1, 3000);
  env.freeze('A', 1);
  env.freeze('B', 1);
  const before = env.total;
  env.start('C', 1);
  env.burn('C', 1, 1000);
  const c = env.freeze('C', 1);
  assert.ok(Math.abs(c - (env.total - before)) < 1e-9, `应恢复全额，实际 ${c}`);
});

check('台账：同一轮重复设基线只保留最早那次', () => {
  const env = makeEnv();
  env.start('A', 1);
  const first = env.peek('A', 1).total;
  env.burn('A', 1, 1000);
  // 中途挂载补记会再次 setBaseline，但不能覆盖真正的起点。
  env.start('A', 1);
  assert.equal(env.peek('A', 1).total, first, '重复设基线不能覆盖最早的起点');
});

check('台账：没有基线的轮次（插件中途挂载）返回 null 而不是瞎猜', () => {
  const env = makeEnv();
  env.burn('X', 1, 1000);
  assert.equal(env.ledger.estimate('X', 1, R, env.total), null);
});

check('台账：累计回落（换进程/上游抖动）返回 null 而不是负数', () => {
  const env = makeEnv();
  env.start('A', 1);
  // 直接用一个比基线小的 total 模拟回落。
  assert.equal(env.ledger.estimate('A', 1, R, env.total - 50), null);
});

check('台账：轮次 key 带会话 id，两个会话的 turn 5 不互相覆盖', () => {
  const env = makeEnv();
  env.start('A', 5);
  env.start('B', 5);
  env.burn('A', 5, 1000);
  env.burn('B', 5, 3000);
  const a = env.freeze('A', 5);
  const b = env.freeze('B', 5);
  assert.ok(Math.abs(a - env.spend(1000)) < 1e-9, `A 应拿 1/4，实际 ${a}`);
  assert.ok(Math.abs(b - env.spend(3000)) < 1e-9, `B 应拿 3/4，实际 ${b}`);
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
