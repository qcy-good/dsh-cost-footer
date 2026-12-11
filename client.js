/**
 * Client half of dsh-cost-footer.
 *
 * The conversation has no per-message footer slot, so the chip is injected into the
 * completed-Turn footer line that already renders `用量 … · 时间`. Every selector lives
 * in SELECTORS; nothing else in this file knows the DOM shape.
 *
 * 每一行页脚只显示**它自己那一轮**的数字：行所在的会话 id 和轮次号都从 DOM 上读
 * （`[data-conversation-session]` / `[data-turn-tail]`），再向 Host 要这一行自己的记录。
 * 绝不把「全局最后一轮」贴到所有行上——那会让别的会话、别的模型的行显示同一个数。
 *
 * Data comes from the Host half (`/dsh-cost-footer/turn.json`) — never estimated here.
 */
window.__ModuleLoader__.load({
  id: 'dsh-cost-footer',
  factory() {
    const ENDPOINT = '/dsh-cost-footer/turn.json';
    const POLL_MS = 1000;
    // 每轮最多补查多少个还没有记录的旧行，避免一次滚出几十行时把 Host 打满。
    const BACKFILL_PER_POLL = 4;
    // 一条旧行查不到记录时最多重试几次：轮次刚结束时 Host 可能还没写完。
    const MISS_RETRY_LIMIT = 20;
    // 已有记录的旧行不是「查过就永久闭嘴」：Host 会把「残段」抬成全量
    // （插件中途挂载时该轮只记到末尾几步，turn 68 差 85 倍），客户端不来取
    // 就等于没修。所以每 RECHECK_MS 允许复查少量旧行，摊薄到每拍一两个。
    const RECHECK_MS = 30000;
    const RECHECK_PER_POLL = 2;
    const SELECTORS = {
      endRow: '[data-clock="end"]',
      endInfo: '[class*="endInfo"]',
      session: '[data-conversation-session]',
      turnTail: '[data-turn-tail]',
      turnRow: '[data-chat-turn]',
    };
    const CHIP_CLASS = 'dsh-cost-footer-cost';

    let enabled = true;
    /** key -> 该行自己的结算记录；null = Host 明确回答「这一行没有记录」。 */
    const records = new Map();
    /** key -> 已经查空的次数，用来在有限次数后放弃补查。 */
    const misses = new Map();
    /** key -> 上一次拿到记录的时刻，用来给旧行安排低频复查。 */
    const checkedAt = new Map();
    /**
     * 当日累计按**渠道**分开缓存：key = provider（'' 表示未知）。
     *
     * 以前这里是全局一份 `daily`，于是页脚每一行都显示同一个数——原生 DeepSeek 的行
     * 顶着 WorkBuddy 的钱（踩过：¥20.30 里 ¥17.91 是 workbuddy 的、¥2.20 是 global 的，
     * 原生只有 ¥0.19）。一行一个口径，必须按 provider 分桶。
     */
    let daily = new Map();
    function dailyOf(provider) {
      const key = provider ? String(provider) : '';
      let bucket = daily.get(key);
      if (!bucket) {
        bucket = { todayUsage: null, creditsToday: null, currency: 'CNY', showToday: true };
        daily.set(key, bucket);
      }
      return bucket;
    }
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
      // 金额一律两位小数（用户 m01291：刚过 12 点「今日 ¥0.0000」位数太碎）。
      return unit + value.toFixed(2);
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
      // 一行只用一个单位口径：WorkBuddy 的轮次整行积分，其他渠道整行金额。
      // 混着写（本轮 ¥1.01 · 今日 274.35 积分）比缺一项更糟。
      //
      // 单位由**渠道**决定，不由「这一轮有没有量到积分」决定。
      // 踩过（m12174）：WorkBuddy 轮次的积分差值那一拍没测到（`credits.turn` 为 null），
      // 旧判定 `useCredits = providerIsWorkBuddy && Number.isFinite(credits.turn)` 就整行
      // 退回人民币，页脚显示「本轮 ¥0.40 · 今日 ¥6.85」——用户看到的是**上游根本没按这个
      // 口径收的钱**，比留白更误导。量不到就写「—」，那才是实话。
      const providerIsWorkBuddy = Boolean(record.credits && record.credits.available);
      const useCredits = providerIsWorkBuddy;
      // 当日累计按这一行自己的渠道取：不同 provider 的钱不能混在一起显示。
      const bucket = dailyOf(record.provider);
      // 正常情况下由每次成功轮询刷新；万一这一 tick 还没读到
      // （刚启动、Host 刚重启），退回这一行自己那份，免得「今日」整段消失。
      const creditsToday =
        Number.isFinite(bucket.creditsToday) && bucket.creditsToday !== null
          ? bucket.creditsToday
          : record.credits && Number.isFinite(record.credits.today)
            ? record.credits.today
            : null;
      const todayUsage =
        Number.isFinite(bucket.todayUsage) && bucket.todayUsage !== null
          ? bucket.todayUsage
          : Number.isFinite(record.todayUsage)
            ? record.todayUsage
            : null;
      return {
        turn: record.turn,
        amount: record.amount,
        currency: record.currency,
        tokens: record.tokens,
        model: record.model,
        modelTag: record.modelTag,
        provider: record.provider,
        creditsTurn: useCredits ? record.credits.turn : null,
        creditsToday: useCredits ? creditsToday : null,
        useCredits,
        providerIsWorkBuddy,
        /**
         * 本区确认免费：上游对已作答的每一轮都明确回了 0 积分。
         *
         * 这种行显示「0.00 积分」会被读成「扣了但金额是零」，而事实是**没扣费**。
         * 也不能退回人民币——那是拿本地价格表给一次没有计费的调用编金额
         * （踩过：国际版 `turns=418 total=0`，页脚显示「本轮 ¥1.93 · 今日 ¥4.38」）。
         */
        free: useCredits && Boolean(record.credits && record.credits.free),
        todayUsage,
        /** 含本轮累计：该轮所在日 0 点 → 该轮结束（含本轮）。 */
        cumulative: Number.isFinite(record.cumulative) ? record.cumulative : null,
        creditsCumulative:
          useCredits && record.credits && Number.isFinite(record.credits.cumulative)
            ? record.credits.cumulative
            : null,
        /**
         * 老行口径：`sameDay=false` 表示这一轮不是今天的。此时不显示「今日」（那是
         * 请求那一刻的今天累计，对昨天/更早的行是误导），改显示「当日」= 该轮所在日
         * 截至该轮结束的累计（Host 的 dayUsage / credits.day）。
         */
        sameDay: record.sameDay !== false,
        dayUsage: record.sameDay === false && Number.isFinite(record.dayUsage) ? record.dayUsage : null,
        creditsDay:
          record.sameDay === false && record.credits && Number.isFinite(record.credits.dayUsage)
            ? record.credits.dayUsage
            : null,
      };
    }

    function chipText(view) {
      const zh = isZh();
      /**
       * 拼成「· 本轮 0.05 积分 · 今日 1.20 积分」这种形式。
       *
       * 不写 `=`（用户 m01103：等号白占位置）；本轮在并发下可能是按 token 占比
       * 分摊出来的估算值（见 estimateTurnCredits），但用户要的就是「这一轮/今天
       * 到底花了多少」，直接给结论即可。
       *
       * 没有数据就**整项不写**，不写「—」：用户说「实在没有数据的那就不显示了呗」（m12956）。
       * 留「—」会让人以为功能坏了，而少一项只是如实说明「这一项没测到」。
       */
      const parts = [];
      /**
       * 老行（不是今天的轮次）用「当日」：该轮所在日、截至该轮结束的累计。
       *
       * 「今日」是请求那一刻的今天累计，挂在昨天那行上就变成「昨日 · 今日 0.00」——
       * 数字没错，是锚点错了（用户 m01390）。今天的行仍写「今日」。
       */
      const sameDay = view.sameDay !== false;
      const cumulativeLabel = zh ? '含本轮累计' : 'incl. this turn';
      // WorkBuddy 轮次：积分是上游按实际扣费给的数，倍率已在其中，本地不做任何换算。
      if (view.useCredits) {
        if (view.free) {
          // 免费区（上游明确回 0 积分）：写「免费」而不是「0.00 积分」，
          // 后者会被读成「扣费成功但金额为零」。
          parts.push((zh ? '本轮' : 'this turn') + ' ' + (zh ? '免费' : 'free'));
        } else if (Number.isFinite(view.creditsTurn)) {
          parts.push((zh ? '本轮' : 'this turn') + ' ' + credits(view.creditsTurn));
        }
        const creditsCumulativeValue = Number.isFinite(view.creditsCumulative)
          ? view.creditsCumulative
          : sameDay ? view.creditsToday : view.creditsDay;
        if (Number.isFinite(creditsCumulativeValue)) {
          parts.push(cumulativeLabel + ' ' + credits(creditsCumulativeValue));
        }
      } else {
        if (Number.isFinite(view.amount)) {
          parts.push((zh ? '本轮' : 'this turn') + ' ' + money(view.amount, view.currency));
        }
        const usageValue = Number.isFinite(view.cumulative)
          ? view.cumulative
          : sameDay ? view.todayUsage : view.dayUsage;
        if (Number.isFinite(usageValue)) {
          parts.push(cumulativeLabel + ' ' + money(usageValue, view.currency));
        }
      }
      let text = parts.length > 0 ? '· ' + parts.join(' · ') : '';
      // 模型名直接写在这一行上：一眼能看出这一轮是哪个模型/渠道算出来的。
      // 渠道后缀只认「原始模型 id」自带的 `-sg`（Host 用 `modelTag` 告诉我们），
      // 不按 provider 一刀切：`workbuddy-global` 里既有带 -sg 的新加坡 id，
      // 也有不带的普通 id，按 provider 补就会把两者混成同一个名字（用户 m05182）。
      const label = modelLabelOf(view);
      if (label) text += ' (' + label + ')';
      return text;
    }

    /**
     * 页脚/悬浮标题里显示的模型名：产品名 + 渠道后缀。
     *
     * 后缀由 `view.modelTag` 决定（Host 从原始模型 id 的 `-sg` 判出）：
     * 只有真正的新加坡 id 才显示 `-sg`；同为国际版、但 id 不带后缀的行保持干净名字。
     */
    function modelLabelOf(view) {
      if (!view.model) return null;
      const name = String(view.model);
      return view.modelTag ? name + '-' + String(view.modelTag) : name;
    }

    function chipTitle(view) {
      const parts = [];
      const modelLabel = modelLabelOf(view);
      if (modelLabel) parts.push(modelLabel);
      if (view.provider) parts.push(String(view.provider));
      if (Number.isFinite(view.tokens)) parts.push(view.tokens.toLocaleString() + ' tok');
      if (view.useCredits) {
        parts.push(
          view.free
            ? isZh()
              ? '本区免费：上游对每一轮都明确回了 0 积分（不是没测到）'
              : 'free region: upstream reported 0 credits for every turn (measured, not missing)'
            : !Number.isFinite(view.creditsTurn)
              ? isZh()
                ? '积分为 WorkBuddy 实际扣费；本轮差值这一拍没测到（上游计价晚一拍或插件中途挂载），故显示「—」'
                : 'credits are WorkBuddy actual charges; this turn’s delta was not measured (upstream pricing lag or mid-turn mount), hence the dash'
              : isZh()
                ? '积分为 WorkBuddy 实际扣费；本轮为轮次内差值，「含本轮累计」为该轮所在日从 0 点到该轮的累计（含本轮）；今日合计见本提示末项（含进行中轮）'
                : 'credits are WorkBuddy actual charges; this turn = in-turn delta, "incl. this turn" = that Beijing day from 00:00 through this turn; today’s total appears at the end (live turn included)',
        );
      } else if (view.providerIsWorkBuddy) {
        // 积分快照只活在 Host 进程内存里（freezeCredits 实测差值），会话日志只有 token
        // 计数、没有积分字段，所以换渠道前的历史行永远补不出积分。这类行按金额显示，
        // 并在 tooltip 里说清楚，免得看着像实测积分。
        parts.push(
          isZh()
            ? 'WorkBuddy 轮次，但这一轮没有积分快照（只在结束当时可测），改按 token 折算金额'
            : 'WorkBuddy turn without a credits snapshot (only measurable at settle time); shown as a token-based estimate',
        );
      }
      // 页脚只放「本轮 + 含本轮累计」；今天总共多少放悬浮提示（用户要求）。
      if (view.useCredits) {
        if (Number.isFinite(view.creditsToday)) {
          parts.push(
            isZh()
              ? '今日积分合计 ' + credits(view.creditsToday)
              : 'today credits ' + credits(view.creditsToday),
          );
        }
      } else if (Number.isFinite(view.todayUsage)) {
        parts.push(
          isZh()
            ? '今日合计 ' + money(view.todayUsage, view.currency)
            : 'today total ' + money(view.todayUsage, view.currency),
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
      // 始终收在行尾：用量 580K tok 22:17 · 本轮 ¥x · 今日/当日 ¥y (model)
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
      const bucket = dailyOf(data.provider);
      bucket.todayUsage =
        typeof data.todayUsage === 'number' ? data.todayUsage : bucket.todayUsage;
      bucket.creditsToday =
        typeof creditsTodayRaw === 'number' ? creditsTodayRaw : bucket.creditsToday;
      bucket.currency = data.currency || bucket.currency || 'CNY';
      bucket.showToday = data.showToday !== false;
      const record = Number.isFinite(data.amount)
        ? {
            turn: data.turn,
            amount: data.amount,
            currency: data.currency,
            tokens: data.tokens,
            // 括号里显示产品名而不是内部路由 id：会话日志写的是 `deepseek-flash`，
            // 照抄会让原生 DeepSeek 的行看起来像另一个模型（见 Host 的 modelDisplayName）。
            model: data.modelName || data.model || null,
            modelId: data.model || null,
            // 渠道标记由 Host 从原始模型 id 判定（带 `-sg` 才是新加坡渠道）；
            // 客户端不再按 provider 猜（用户 m05182：之前能区分出 -sg 新加坡渠道）。
            modelTag: typeof data.modelTag === 'string' ? data.modelTag : null,
            provider: data.provider,
            // 这一行自己的「今日」备份：全局值暂时读不到时用它顶上。
            todayUsage: typeof data.todayUsage === 'number' ? data.todayUsage : null,
            /**
             * 老行（不是今天的轮次）：`sameDay=false` 时改用「当日」口径。
             *
             * 这两个字段必须按记录走，不能进按渠道的 daily 桶：同一渠道的「当日」
             * 因轮次而异（取决于该轮结束时刻），进桶就会一行显示另一行的当日。
             */
            sameDay: data.sameDay !== false,
            dayUsage: typeof data.dayUsage === 'number' ? data.dayUsage : null,
            cumulative: typeof data.cumulative === 'number' ? data.cumulative : null,
            credits: data.credits && typeof data.credits === 'object' ? data.credits : null,
          }
        : null;
      records.set(sessionId + '#' + turn, record);
      if (record) checkedAt.set(sessionId + '#' + turn, Date.now());
      // Host 说「这一行正在从会话日志补」：这次查空不算 miss，否则客户端数够
      // MISS_RETRY_LIMIT 就永久放弃，回填结果再也贴不上来。pending 随返回值走，
      // 不放在循环外共享，免得一行刚补到就替下一行改了判定。
      return { record, pending: data.pending === true && !record };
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
        let recheck = 0;
        const now = Date.now();
        for (const entry of rows) {
          const isNewest = newestTurn.get(entry.sessionId) === entry.turn;
          const hasRecord = records.get(entry.key) != null;
          const attempts = misses.get(entry.key) || 0;
          // 最新那一行永远重问：它的记录要等 turn/end 才落定，当日累计也在涨。
          if (!isNewest) {
            if (hasRecord) {
              // 「有记录」不等于「永远正确」：Host 会把残段抬成全量（插件中途挂载
              // 时该轮只记到末尾几步，turn 68 差 85 倍）。所以有记录的行也按
              // RECHECK_MS 低频复查，且每拍限量，避免滚屏时把 Host 打满。
              const seenAt = checkedAt.get(entry.key);
              if (seenAt !== undefined && now - seenAt < RECHECK_MS) continue;
              if (recheck >= RECHECK_PER_POLL) continue;
              recheck += 1;
            } else {
              // 没记录的行：有限次重试后就放弃，免得永久留白的行一直占用额度。
              if (attempts >= MISS_RETRY_LIMIT) continue;
            }
            // 额度用完只跳这一行，不能 break：最新那行在 DOM 末尾，
            // 提前退出循环会让它再也轮不到重问，页脚当场停在旧数上。
            if (backfill >= BACKFILL_PER_POLL) continue;
            backfill += 1;
          }
          try {
            const result = await fetchRecord(entry.sessionId, entry.turn);
            if (result.record) misses.delete(entry.key);
            // Host 正在回填这一行：不计 miss，下一拍继续问。
            else if (!result.pending) misses.set(entry.key, attempts + 1);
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
      // 只给 selftest 用：把纯函数暴露出去，好让「缺积分退回金额」这类规则被断言钉住。
      // 运行时不读这个字段，ModuleLoader 也只用 apply。
      __pure: { money, credits, viewOf, chipText, chipTitle },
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
