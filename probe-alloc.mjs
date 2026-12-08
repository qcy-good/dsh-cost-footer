/**
 * 端到端验证「按轮次基线 + token 占比分摊」。
 *
 * 这个探针**直接 import 真实实现**（`createTurnLedger`），不再复刻一份算法。
 * 教训：早先的版本复刻了算法自测，结果闭包里三个函数被一段孤立注释整块注释掉，
 * 探针照样全绿——复刻对了不等于真实代码对了。
 */
import assert from 'node:assert/strict';
import { createTurnLedger } from './index.js';

const PRICE = 0.00002; // 每 token 积分，只为让数字可读
const spend = (tokens) => tokens * PRICE;

/** 造一个「上游累加器 + 台账」的环境，模拟真实事件序列。 */
function makeEnv() {
  const ledger = createTurnLedger({ limit: 64 });
  let total = 100.0;
  const R = 'global';
  return {
    ledger,
    get total() {
      return total;
    },
    /** 某一轮开始：先记基线（真实代码在 turn/start 里做这件事）。 */
    start(sid, turn) {
      ledger.setBaseline(R, ledger.keyOf(sid, turn), total, 0);
    },
    /** 某一轮烧掉 tokens：台账记累计，上游累加器跟着涨。 */
    burn(sid, turn, tokens) {
      const key = ledger.keyOf(sid, turn);
      const prev = (ledger.getBaseline(R, key) || {}).tokens || 0;
      ledger.bumpTokens(R, key, prev + tokens);
      total += spend(tokens);
    },
    /** 定格：真实代码里是 freezeCredits 里那两步（先只读估算，再提交一次）。 */
    freeze(sid, turn) {
      const value = ledger.estimate(sid, turn, R, total);
      ledger.commit(sid, turn, R, total, value);
      ledger.drop(sid, turn, R);
      return value;
    },
  };
}

// ── 场景 1：无并发 → 必须是精确差值 ──────────────────────────────────────
{
  const env = makeEnv();
  const before = env.total;
  env.start('A', 1);
  env.burn('A', 1, 1000);
  const got = env.freeze('A', 1);
  const want = env.total - before;
  assert.ok(Math.abs(got - want) < 1e-9, `无并发应为精确差值 ${want}，实际 ${got}`);
  console.log(`  PASS  无并发 → ${got.toFixed(6)}（精确差值）`);
}

// ── 场景 2：两轮并发、各自 token 不同 ───────────────────────────────────
{
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('A', 1, 3000);
  env.burn('B', 1, 1000);
  const a = env.freeze('A', 1);
  const b = env.freeze('B', 1);
  assert.ok(a !== null && b !== null, `并发下不该是 null：a=${a} b=${b}`);
  // 窗口总量 4000，A 占 3/4 → 0.06；B 占 1/4 → 0.02
  assert.ok(Math.abs(a - spend(3000)) < 1e-9, `A 应 ${spend(3000)}，实际 ${a}`);
  assert.ok(Math.abs(b - spend(1000)) < 1e-9, `B 应 ${spend(1000)}，实际 ${b}`);
  console.log(`  PASS  两轮并发 → A=${a.toFixed(6)} B=${b.toFixed(6)}（各拿自己那份）`);
}

// ── 场景 3：先开始的轮次**先**定格（旧代码必报 null 的形态）──────────────
{
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('B', 1, 2000);
  env.burn('A', 1, 2000);
  const a = env.freeze('A', 1);
  assert.ok(a !== null && a > 0, `先开始先定格必须是正数，实际 ${a}`);
  assert.ok(Math.abs(a - spend(2000)) < 1e-9, `A 应拿一半 ${spend(2000)}，实际 ${a}`);
  const b = env.freeze('B', 1);
  assert.ok(b !== null && b > 0, `B 也必须是正数，实际 ${b}`);
  assert.ok(Math.abs(b - spend(2000)) < 1e-9, `B 应拿一半 ${spend(2000)}，实际 ${b}`);
  console.log(`  PASS  先开始先定格 → A=${a.toFixed(6)} B=${b.toFixed(6)}（都不为 null）`);
}

// ── 场景 4：三轮并发，份额之和等于窗口增量（守恒）─────────────────────────
{
  const env = makeEnv();
  const before = env.total;
  for (const s of ['A', 'B', 'C']) env.start(s, 1);
  for (const s of ['A', 'B', 'C']) env.burn(s, 1, 1000);
  const vals = ['A', 'B', 'C'].map((s) => env.freeze(s, 1));
  assert.ok(vals.every((v) => v !== null && v > 0), `三轮都该有值：${vals}`);
  const sum = vals.reduce((x, y) => x + y, 0);
  const window = env.total - before;
  // 守恒：谁都不能凭空多拿，总和不能超过窗口（允许浮点误差）。
  assert.ok(sum <= window + 1e-9, `份额之和 ${sum} 超过窗口增量 ${window}`);
  assert.ok(Math.abs(sum - window) < 1e-9, `份额之和应等于窗口增量：${sum} vs ${window}`);
  console.log(`  PASS  三轮并发守恒 → 和=${sum.toFixed(6)} = 窗口 ${window.toFixed(6)}`);
}

// ── 场景 5：已结束的轮次不再参与后续分摊 ────────────────────────────────
{
  const env = makeEnv();
  env.start('A', 1);
  env.burn('A', 1, 5000);
  env.freeze('A', 1);
  const before = env.total;
  env.start('B', 1);
  env.burn('B', 1, 1000);
  const b = env.freeze('B', 1);
  const want = env.total - before;
  assert.ok(Math.abs(b - want) < 1e-9, `A 结束后不该再参与分摊：应 ${want}，实际 ${b}`);
  console.log(`  PASS  已结束轮次不参与分摊 → ${b.toFixed(6)}`);
}

// ── 场景 6：重试期间反复估算不能重复记账（只读性）───────────────────────
{
  const env = makeEnv();
  env.start('A', 1);
  env.start('B', 1);
  env.burn('A', 1, 2000);
  env.burn('B', 1, 2000);
  // 模拟 freezeCredits 的重试循环：estimate 调多次，commit 只调一次。
  const keyA = env.ledger.keyOf('A', 1);
  const keyB = env.ledger.keyOf('B', 1);
  const baseBeforeA = { ...env.ledger.getBaseline('global', keyA) };
  const baseBeforeB = { ...env.ledger.getBaseline('global', keyB) };
  for (let i = 0; i < 5; i += 1) env.ledger.estimate('A', 1, 'global', env.total);
  const afterA = env.ledger.getBaseline('global', keyA);
  const afterB = env.ledger.getBaseline('global', keyB);
  assert.equal(afterA.total, baseBeforeA.total, 'estimate 不能改自己的基线');
  assert.equal(afterB.total, baseBeforeB.total, 'estimate 不能改别人的基线');
  assert.equal(afterB.credit, baseBeforeB.credit, 'estimate 不能给别人记账');
  console.log('  PASS  估算只读 → 反复调用不改台账');
}

// ── 场景 7：并发结束后，下一轮拿到的必须是全额 ──────────────────────────
{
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
  const want = env.total - before;
  assert.ok(Math.abs(c - want) < 1e-9, `并发结束后应拿全额：应 ${want}，实际 ${c}`);
  console.log(`  PASS  并发结束后恢复精确 → ${c.toFixed(6)}`);
}

console.log('\n分摊验证全部通过（直接测真实实现 createTurnLedger）。');
