/**
 * Client half of turn-cost-footer.
 *
 * The conversation has no per-message footer slot, so the chip is injected into the
 * completed-Turn footer line that already renders `用量 … · 时间`. Every selector lives
 * in SELECTORS; nothing else in this file knows the DOM shape.
 *
 * 每一行页脚只显示**它自己那一轮**的数字：行所在的会话 id 和轮次号都从 DOM 上读
 * （`[data-conversation-session]` / `[data-turn-tail]`），再向 Host 要这一行自己的记录。
 * 绝不把「全局最后一轮」贴到所有行上——那会让别的会话、别的模型的行显示同一个数。
 *
 * Data comes from the Host half (`/turn-cost-footer/turn.json`) — never estimated here.
 */
window.__ModuleLoader__.load({
  id: 'turn-cost-footer',
  factory() {
    const ENDPOINT = '/turn-cost-footer/turn.json';
    const POLL_MS = 1000;
    // 每轮最多补查多少个还没有记录的旧行，避免一次滚出几十行时把 Host 打满。
    const BACKFILL_PER_POLL = 4;
    // 一条旧行查不到记录时最多重试几次：轮次刚结束时 Host 可能还没写完。
    const MISS_RETRY_LIMIT = 20;
    const SELECTORS = {
      endRow: '[data-clock="end"]',
      endInfo: '[class*="endInfo"]',
      session: '[data-conversation-session]',
      turnTail: '[data-turn-tail]',
      turnRow: '[data-chat-turn]',
    };
    const CHIP_CLASS = 'turn-cost-footer-cost';

    let enabled = true;
    /** key -> 该行自己的结算记录；null = Host 明确回答「这一行没有记录」。 */
    const records = new Map();
    /** key -> 已经查空的次数，用来在有限次数后放弃补查。 */
    const misses = new Map();
    /** 全局口径的当日累计（所有行共用同一份，随每次成功轮询刷新）。 */
    let daily = { todayUsage: null, creditsToday: null, currency: 'CNY', showToday: true };
    let unreachable = 0;
    let pollTimer = 0;
    let reconcileTimer = 0;
    let observer = null;
    let stopped = false;
    let polling = false;

    function isZh() {
      const lang = (document.documentElement && document.documentElement.lang) || navigator.language || '';
      return /^zh/i.test(lang);
    }

    function money(amount, currency) {
      const value = Number(amount);
      if (!Number.isFinite(value)) return '';
      const unit = !currency || currency === 'CNY' ? '¥' : currency + ' ';
      // 角以下的小额保留更多位，避免显示成 ¥0.00。
      const digits = value >= 0.1 ? 2 : value >= 0.001 ? 3 : 4;
      return unit + value.toFixed(digits);
    }

    function credits(value) {
      // null / '' 都是「这一轮没读到」，不能经 Number() 变成 0.00。
      if (value === null || value === undefined || value === '') return '—';
      const n = Number(value);
      if (!Number.isFinite(n)) return '—';
      // 积分一律保留两位（96.57 / 145.88），上四位数才省掉小数。
      const digits = n >= 1000 ? 0 : 2;
      return n.toFixed(digits) + ' ' + (isZh() ? '积分' : 'cr');
    }

    /** 行自己的记录 + 全局当日累计 → 这一行要显示的记录。 */
    function viewOf(record) {
      if (!record) return null;
      const useCredits = Boolean(record.credits && record.credits.available);
      // 当日累计是全局口径，正常情况下由每次成功轮询刷新；万一这一 tick 还没读到
      // （刚启动、Host 刚重启），退回这一行自己那份，免得「今日」整段消失。
      const creditsToday =
        Number.isFinite(daily.creditsToday) && daily.creditsToday !== null
          ? daily.creditsToday
          : record.credits && Number.isFinite(record.credits.today)
            ? record.credits.today
            : null;
      const todayUsage =
        Number.isFinite(daily.todayUsage) && daily.todayUsage !== null
          ? daily.todayUsage
          : Number.isFinite(record.todayUsage)
            ? record.todayUsage
            : null;
      return {
        turn: record.turn,
        amount: record.amount,
        currency: record.currency,
        tokens: record.tokens,
        model: record.model,
        provider: record.provider,
        creditsTurn: useCredits ? record.credits.turn : null,
        creditsToday: useCredits ? creditsToday : null,
        useCredits,
        todayUsage,
      };
    }

    function chipText(view) {
      const zh = isZh();
      let text;
      // WorkBuddy 轮次：积分是上游按实际扣费给的数，倍率已在其中，本地不做任何换算。
      if (view.useCredits) {
        text = '· ' + (zh ? '本轮' : 'this turn') + ' ' + credits(view.creditsTurn);
        if (Number.isFinite(view.creditsToday)) {
          text += ' · ' + (zh ? '今日' : 'today') + ' ' + credits(view.creditsToday);
        }
      } else {
        text = '· ' + (zh ? '本轮' : 'this turn') + ' ' + money(view.amount, view.currency);
        if (Number.isFinite(view.todayUsage)) {
          text += ' · ' + (zh ? '今日' : 'today') + ' ' + money(view.todayUsage, view.currency);
        }
      }
      // 模型名直接写在这一行上：一眼能看出这一轮是哪个模型/渠道算出来的。
      if (view.model) text += ' (' + String(view.model) + ')';
      return text;
    }

    function chipTitle(view) {
      const parts = [];
      if (view.model) parts.push(String(view.model));
      if (view.provider) parts.push(String(view.provider));
      if (Number.isFinite(view.tokens)) parts.push(view.tokens.toLocaleString() + ' tok');
      if (view.useCredits) {
        parts.push(
          isZh()
            ? '积分为 WorkBuddy 实际扣费；本轮为轮次内差值，今日为北京时间自然日累计（含子代理）'
            : 'credits are WorkBuddy actual charges; turn = in-turn delta, today = Beijing calendar day (subagents included)',
        );
      }
      return parts.join(' · ');
    }

    function isChip(el) {
      return Boolean(el && el.classList && el.classList.contains(CHIP_CLASS));
    }

    /** 时钟节点：页脚里形如 22:17 的那个元素（可能带 time/clock 类名）。 */
    function timeNode(info) {
      const kids = info.children;
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        const el = kids[i];
        if (isChip(el)) continue;
        if (el.tagName === 'TIME' || /time|clock/i.test(String(el.className || ''))) return el;
      }
      return null;
    }

    function lastNonChip(info) {
      const kids = info.children;
      for (let i = kids.length - 1; i >= 0; i -= 1) {
        if (!isChip(kids[i])) return kids[i];
      }
      return null;
    }

    /** 页面里每一个「已结束一轮」的页脚，以及它自己的会话 id / 轮次号。 */
    function footerRows() {
      const out = [];
      for (const row of document.querySelectorAll(SELECTORS.endRow)) {
        const info = row.querySelector(SELECTORS.endInfo) || row;
        const scope = row.closest(SELECTORS.session);
        const sessionId = scope ? scope.getAttribute('data-conversation-session') || '' : '';
        const tail = row.closest(SELECTORS.turnTail);
        const turnHost = tail || row.closest(SELECTORS.turnRow);
        const rawTurn = turnHost
          ? turnHost.getAttribute(tail ? 'data-turn-tail' : 'data-chat-turn')
          : null;
        const turn = rawTurn === null || rawTurn === '' ? null : Number(rawTurn);
        if (!sessionId || turn === null || !Number.isSafeInteger(turn)) continue;
        out.push({ info, sessionId, turn, key: sessionId + '#' + turn });
      }
      return out;
    }

    function removeChips() {
      for (const el of document.querySelectorAll('.' + CHIP_CLASS)) el.remove();
    }

    function renderRow(entry) {
      const { info, turn, key } = entry;
      const view = viewOf(records.get(key) || null);
      let chip = info.querySelector('.' + CHIP_CLASS);
      // Host 没有这一行的记录（插件在轮次结束后才挂载、或该轮早于重启）：留白，不编数。
      if (!view) {
        if (chip) chip.remove();
        return;
      }
      const anchor = timeNode(info) || lastNonChip(info);
      const text = chipText(view);
      if (!chip) {
        chip = document.createElement('span');
        chip.className = CHIP_CLASS;
        chip.style.whiteSpace = 'nowrap';
      }
      if (chip.getAttribute('data-turn') !== String(turn)) chip.setAttribute('data-turn', String(turn));
      if (chip.getAttribute('data-key') !== key) chip.setAttribute('data-key', key);
      if (view.useCredits) chip.setAttribute('data-credits', '1');
      else chip.removeAttribute('data-credits');
      if (view.model) chip.setAttribute('data-model', String(view.model));
      else chip.removeAttribute('data-model');
      if (chip.textContent !== text) chip.textContent = text;
      const title = chipTitle(view);
      if (chip.title !== title) chip.title = title;
      // 字号跟随时钟，避免比“22:17”明显大一号。
      if (anchor) {
        const size = getComputedStyle(anchor).fontSize;
        if (size && chip.style.fontSize !== size) chip.style.fontSize = size;
      }
      // 始终收在行尾：用量 580K tok 22:17 · 本轮 ¥x · 今日 ¥y (model)
      if (anchor) {
        if (anchor.nextElementSibling !== chip) anchor.after(chip);
      } else if (!chip.isConnected) {
        info.appendChild(chip);
      }
    }

    function renderAll() {
      if (stopped) return;
      if (!enabled) {
        removeChips();
        return;
      }
      for (const entry of footerRows()) renderRow(entry);
    }

    function reconcileSoon() {
      if (stopped || reconcileTimer) return;
      reconcileTimer = setTimeout(() => {
        reconcileTimer = 0;
        renderAll();
      }, 120);
    }

    /** The Host half is gone (row disabled, uninstalled, restarting): stop showing a stale chip. */
    function unavailable() {
      unreachable += 1;
      if (unreachable >= 2) {
        records.clear();
        misses.clear();
        removeChips();
      }
    }

    async function fetchRecord(sessionId, turn) {
      const url =
        ENDPOINT +
        '?session=' +
        encodeURIComponent(sessionId) +
        '&turn=' +
        encodeURIComponent(String(turn));
      const response = await fetch(url, { cache: 'no-store' });
      if (!response.ok) throw new Error('http ' + response.status);
      const data = await response.json();
      if (!data || data.ok !== true) throw new Error('bad payload');
      unreachable = 0;
      if (data.enabled === false) enabled = false;
      // 当日累计是全局口径，所有行共用一份，只有「真的读到数」时才覆盖：
      // 读到 null 就保留旧值，免得某一次没读到就把所有行上的「今日」抹掉。
      // credits.today 与这一行是不是 WorkBuddy 无关（Host 恒按全局口径返回），
      // 所以这里只看有没有数，不看 credits.available——那一项说的是「这一行能不能显示积分」。
      const creditsTodayRaw = data.credits ? data.credits.today : null;
      daily = {
        todayUsage:
          typeof data.todayUsage === 'number' ? data.todayUsage : daily.todayUsage,
        creditsToday:
          typeof creditsTodayRaw === 'number' ? creditsTodayRaw : daily.creditsToday,
        currency: data.currency || daily.currency || 'CNY',
        showToday: data.showToday !== false,
      };
      const record = Number.isFinite(data.amount)
        ? {
            turn: data.turn,
            amount: data.amount,
            currency: data.currency,
            tokens: data.tokens,
            model: data.model,
            provider: data.provider,
            // 这一行自己的「今日」备份：全局值暂时读不到时用它顶上。
            todayUsage: typeof data.todayUsage === 'number' ? data.todayUsage : null,
            credits: data.credits && typeof data.credits === 'object' ? data.credits : null,
          }
        : null;
      records.set(sessionId + '#' + turn, record);
      return record;
    }

    async function poll() {
      if (stopped || polling) return;
      polling = true;
      try {
        const rows = footerRows();
        if (!rows.length) return;
        // 每个会话“最后那一轮”每 tick 都重读：它的记录会在 turn/end 之后才落定，当日累计也在涨。
        const newestTurn = new Map();
        for (const entry of rows) {
          const prev = newestTurn.get(entry.sessionId);
          if (prev === undefined || entry.turn > prev) newestTurn.set(entry.sessionId, entry.turn);
        }
        let backfill = 0;
        for (const entry of rows) {
          const isNewest = newestTurn.get(entry.sessionId) === entry.turn;
          const known = records.get(entry.key) != null;
          const attempts = misses.get(entry.key) || 0;
          if (!isNewest) {
            // 旧行一旦查到记录就不再重查；查不到的多试几次，避免「刚结束还查不到」被永久留白。
            if (known) continue;
            if (attempts >= MISS_RETRY_LIMIT) continue;
            if (backfill >= BACKFILL_PER_POLL) continue;
            backfill += 1;
          }
          try {
            const record = await fetchRecord(entry.sessionId, entry.turn);
            if (record) misses.delete(entry.key);
            else misses.set(entry.key, attempts + 1);
          } catch {
            unavailable();
            break;
          }
        }
        renderAll();
      } finally {
        polling = false;
      }
    }

    function stop() {
      stopped = true;
      if (pollTimer) clearInterval(pollTimer);
      if (reconcileTimer) clearTimeout(reconcileTimer);
      if (observer) observer.disconnect();
      removeChips();
    }

    return {
      inject: [],
      apply(ctx) {
        if (typeof ctx === 'object' && ctx && typeof ctx.effect === 'function') {
          ctx.effect(() => () => stop());
        }
        pollTimer = setInterval(poll, POLL_MS);
        observer = new MutationObserver(() => {
          if (enabled) reconcileSoon();
        });
        observer.observe(document.body, { childList: true, subtree: true });
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') poll();
        });
        poll();
      },
    };
  },
});
