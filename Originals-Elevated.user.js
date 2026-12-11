// ==UserScript==
// @name         Originals Elevated
// @namespace    originals-elevated
// @version      0.7.0
// @description  Dice control panel for Stake Originals. Your token never leaves Stake.
// @match        https://stake1022.com/*
// @include      /^https:\/\/([^/]*\.)?stake\d*\.[a-z.]+\/.*$/
// @updateURL    https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @downloadURL  https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 1. CONFIG & STATE
   * ------------------------------------------------------------------ */

  // Requests only ever go to the Stake site you are on (same origin).
  const API = location.origin + '/_api/graphql';

  const DICE_MUTATION = `
    mutation DiceRoll(
      $amount: Float!, $target: Float!, $condition: CasinoGameDiceConditionEnum!,
      $currency: CurrencyEnum!, $identifier: String!
    ) {
      diceRoll(
        amount: $amount, target: $target, condition: $condition,
        currency: $currency, identifier: $identifier
      ) {
        id amount payout payoutMultiplier currency
        state { ... on CasinoGameDice { result target condition } }
      }
    }`;

  // Stake's own price list: value of 1 coin in each fiat currency.
  const RATE_QUERY = `query CurrencyRates { info { currencies { name idr } } }`;

  // "Acund 1.48x": 3 steps, each a multiple of the current base bet.
  // Win → next step. Win on the last step → back to the original base bet.
  // Lose on any step → base bet doubles, start again at step 1.
  const ACUND_STEPS = [
    { factor: 1,   target: 1.48 },
    { factor: 1.5, target: 1.29 },
    { factor: 2,   target: 1.13 },
  ].map((s) => {
    const chance = Math.round((99 / s.target) * 100) / 100; // closest chance Stake allows (2 decimals)
    return Object.assign(s, { chance });
  });

  const DEFAULTS = {
    mode: 'simulation',   // 'simulation' (real 0-value bets, fake credit) or 'real'
    token: '',            // blank = use your logged-in session cookie
    currency: 'usdt',     // wallet coin the bets are placed in
    idrRate: 0,           // IDR per 1 coin; 0 = use Stake's current rate
    simBalance: 10000000, // simulation credit (IDR)
    strategy: 'custom',   // 'custom' or 'acund148'
    baseBet: 0,           // IDR
    condition: 'above',   // roll over / under
    target: 50.5,
    chance: 49.5,         // win chance in % (always kept in sync with target)
    onWin: 'reset',
    onWinPct: 0,
    onLoss: 'reset',
    onLossPct: 100,
    stopProfit: 0,        // IDR, 0 = off
    stopLoss: 0,          // IDR, required for real-money bets
    maxBet: 0,            // IDR, 0 = off
    maxBets: 0,           // 0 = no limit
    maxSpeed: 7,          // bets per second (0 = no limit)
    parallel: 1,          // bets in flight at once (1 = wait for each result)
    maxErrors: 3,         // stop after this many errors in a row (0 = never stop)
  };

  let cfg = Object.assign({}, DEFAULTS, GM_getValue('cfg', {}));
  const saveCfg = () => GM_setValue('cfg', cfg);

  const state = {
    running: false, bets: 0, wins: 0, losses: 0, inflight: 0,
    profit: 0, wagered: 0, streak: 0, errors: 0,
    customBet: 0,                 // next bet for the custom strategy (IDR)
    acund: { step: 0, base: 0 },  // Acund 1.48x progress
    simBalance: 0, startedAt: 0, rttSum: 0, rttCount: 0, nextSlot: 0,
    stakeRate: 0,                 // IDR per coin, from Stake
    rate: 0,                      // rate used for the current run
  };

  // Session = what the graph and stats show. Keeps adding across runs (and reloads) until Reset.
  const NEW_SESSION = () => ({ bets: 0, wins: 0, losses: 0, wagered: 0, profit: 0, pts: [[0, 0]] });
  let sess = Object.assign(NEW_SESSION(), GM_getValue('sess', {}));
  let sessDirty = 0;
  const saveSess = () => { GM_setValue('sess', sess); sessDirty = 0; };

  const isSim = () => cfg.mode === 'simulation';
  const isAcund = () => cfg.strategy === 'acund148';
  const coinName = () => (cfg.currency || '').trim().toUpperCase();

  /* ------------------------------------------------------------------ *
   * 2. HELPERS
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round8 = (n) => Math.round(n * 1e8) / 1e8;
  const round4 = (n) => Math.round(n * 1e4) / 1e4;
  const round2 = (n) => Math.round(n * 100) / 100;
  const fmt = (n, d = 8) => {
    const s = Number(n).toFixed(d).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  };
  const idr = (n) => {
    const sign = n < 0 ? '-' : '';
    return sign + 'Rp ' + Math.abs(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
  };
  const signed = (s, n) => (n > 0 ? '+' : '') + s;
  const rid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')).join('');

  // above: win if result > target → chance = 100 - target
  // below: win if result < target → chance = target
  const chanceFromTarget = (cond, t) => round4(cond === 'above' ? 100 - t : t);
  const targetFromChance = (cond, c) => round4(cond === 'above' ? 100 - c : c);
  const multiplierFor = (chance) => Math.floor((99 / chance) * 1e4) / 1e4; // 1% house edge

  // IDR ⇄ coin
  const currentRate = () => (cfg.idrRate > 0 ? cfg.idrRate : state.stakeRate);
  const toCoin = (idrAmount, rate = currentRate()) => (rate > 0 ? round8(idrAmount / rate) : 0);

  function getToken() {
    if (cfg.token.trim()) return cfg.token.trim();
    const m = document.cookie.match(/(?:^|;\s*)session=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  function errorText(json, res) {
    return (json && (
      (json.errors && json.errors[0] && json.errors[0].message) ||
      (json.error && (json.error.message || json.error)) ||
      json.message
    )) || ('HTTP ' + res.status);
  }

  async function gql(body) {
    const token = getToken();
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-access-token'] = token;
    const res = await fetch(API, {
      method: 'POST', credentials: 'include', headers, body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || (json.errors && json.errors.length)) throw new Error(errorText(json, res));
    return json.data;
  }

  /* ------------------------------------------------------------------ *
   * 3. RATE & ROLLS
   * ------------------------------------------------------------------ */

  async function fetchStakeRate() {
    const coin = cfg.currency.trim().toLowerCase();
    const data = await gql({ query: RATE_QUERY });
    const list = data && data.info && data.info.currencies;
    const c = list && list.find((x) => x.name === coin);
    if (!c || !(c.idr > 0)) throw new Error('Stake has no IDR rate for ' + coin.toUpperCase());
    state.stakeRate = c.idr;
    return c.idr;
  }

  async function refreshRate(quiet) {
    try {
      const r = await fetchStakeRate();
      if (!quiet) log(`Stake rate: 1 ${coinName()} = ${idr(r)}`, 'info');
    } catch (e) {
      if (!quiet || cfg.idrRate <= 0) log('Rate: ' + e.message, 'err');
    }
    updateConversions();
  }

  async function diceRoll(coinAmount, bet) {
    if (!getToken()) throw new Error('No token: log in, or paste your API token');
    const data = await gql({
      query: DICE_MUTATION,
      variables: {
        amount: coinAmount,
        target: bet.target,
        condition: cfg.condition,
        currency: cfg.currency.trim().toLowerCase(),
        identifier: rid(),
      },
    });
    const d = data && data.diceRoll;
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    return d;
  }

  // Places one bet. Amounts are IDR; the coin amount is worked out from the rate.
  // Simulation places a REAL 0-value bet (real result, real bet ID) and applies
  // your simulated IDR amount to the simulation balance.
  async function placeBet(bet) {
    const coin = isSim() ? 0 : toCoin(bet.amount, state.rate);
    if (!isSim() && bet.amount > 0 && coin <= 0) throw new Error('Bet too small after conversion');

    const d = await diceRoll(coin, bet);
    const result = d.state && d.state.result;
    const won = result != null
      ? (cfg.condition === 'above' ? result > bet.target : result < bet.target)
      : d.payoutMultiplier > 0;
    const mult = won ? (d.payoutMultiplier > 0 ? d.payoutMultiplier : bet.mult) : 0;
    return { id: d.id, amount: bet.amount, coin, payout: round2(bet.amount * mult), mult, won, result };
  }

  /* ------------------------------------------------------------------ *
   * 4. STRATEGIES
   * ------------------------------------------------------------------ */

  function makeBet(amount, chance, target) {
    if (target == null) target = round2(targetFromChance(cfg.condition, chance));
    return { amount: round2(amount), chance, target, mult: multiplierFor(chance) };
  }

  // What the next bet is going to be.
  function planNext() {
    if (isAcund()) {
      const s = ACUND_STEPS[state.acund.step];
      return Object.assign(makeBet(state.acund.base * s.factor, s.chance), { step: state.acund.step + 1 });
    }
    return makeBet(state.customBet, cfg.chance, cfg.target);
  }

  // Move the strategy forward after a result.
  function afterResult(won) {
    if (isAcund()) {
      const a = state.acund;
      if (won) {
        a.step++;
        if (a.step >= ACUND_STEPS.length) { a.step = 0; a.base = cfg.baseBet; } // full cycle won
      } else {
        a.base = round2(a.base * 2); // lose on any step → double base, start over
        a.step = 0;
      }
      return;
    }
    if (cfg.parallel > 1) return; // fixed bet in parallel mode
    const mode = won ? cfg.onWin : cfg.onLoss;
    const pct = won ? cfg.onWinPct : cfg.onLossPct;
    state.customBet = mode === 'increase' ? round2(state.customBet * (1 + pct / 100)) : cfg.baseBet;
  }

  /* ------------------------------------------------------------------ *
   * 5. MAIN LOOP
   * ------------------------------------------------------------------ */

  function validate() {
    if (!cfg.currency.trim()) return 'Set your wallet coin (e.g. usdt)';
    if (cfg.baseBet < 0) return 'Base bet cannot be negative';
    if (!isAcund() && !(cfg.chance >= 0.0001 && cfg.chance <= 100))
      return 'Win chance must be 0.0001–100% (check target)';
    if (!(cfg.parallel >= 1 && cfg.parallel <= 10)) return 'Bets at once must be 1–10';
    if (!isAcund() && cfg.parallel > 1 && (cfg.onWin !== 'reset' || cfg.onLoss !== 'reset'))
      return 'Bets at once > 1 only works with a fixed bet (On win/On loss = reset)';
    if (cfg.maxSpeed < 0) return 'Max speed cannot be negative';

    if (isSim()) {
      if (cfg.baseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
    } else {
      if (cfg.baseBet > 0 && !(cfg.stopLoss > 0))
        return 'Set a stop-loss before betting real money';
    }
    return '';
  }

  function stop(reason) {
    const wasRunning = state.running;
    state.running = false;
    if (wasRunning && reason) log('Stopped: ' + reason, 'warn');
    render();
  }

  function record(r, bet) {
    const net = r.payout - r.amount;
    state.bets++;
    state.wagered = round2(state.wagered + r.amount);
    state.profit = round2(state.profit + net);

    // Session (graph + stats)
    sess.bets++;
    sess.wagered = round2(sess.wagered + r.amount);
    sess.profit = round2(sess.profit + net);
    if (r.won) sess.wins++; else sess.losses++;
    sess.pts.push([sess.bets, sess.profit]);
    if (sess.pts.length > 4000) // keep the graph light: thin out old points, keep the last one
      sess.pts = sess.pts.filter((pt, i, a) => i % 2 === 0 || i === a.length - 1);
    if (++sessDirty >= 25) saveSess();

    if (r.won) { state.wins++; state.streak = state.streak > 0 ? state.streak + 1 : 1; }
    else       { state.losses++; state.streak = state.streak < 0 ? state.streak - 1 : -1; }

    const roll = r.result != null ? fmt(r.result, 4) : '?';
    const step = bet.step ? ` s${bet.step}` : '';
    log(`#${state.bets}${step} ${r.won ? 'WIN ' : 'LOSS'} ${roll} x${fmt(bet.mult, 4)} | ${idr(r.amount)} | ` +
        `${signed(idr(net), net)}` + (r.id ? ` | id ${r.id}` : ''),
        r.won ? 'win' : 'loss');
  }

  // Keeps the overall pace at "Max speed" bets per second, shared by all workers.
  async function pace() {
    if (!(cfg.maxSpeed > 0)) return;
    const gap = 1000 / cfg.maxSpeed;
    const now = performance.now();
    const at = Math.max(now, state.nextSlot);
    state.nextSlot = at + gap;
    if (at > now) await sleep(at - now);
  }

  // One worker = one bet at a time. "Bets at once" runs several workers together.
  async function worker() {
    while (state.running) {
      if (cfg.maxBets > 0 && state.bets + state.inflight >= cfg.maxBets) break;

      await pace();
      if (!state.running) break;

      const bet = planNext();

      // Safety checks BEFORE placing the bet.
      // Bets still waiting for an answer are counted as if they all lose,
      // so the stop-loss holds even with several bets in flight.
      if (cfg.maxBet > 0 && bet.amount > cfg.maxBet) {
        stop('next bet ' + idr(bet.amount) + ' is above max bet'); break;
      }
      if (cfg.stopLoss > 0 && state.profit - (state.inflight + 1) * bet.amount < -cfg.stopLoss) {
        if (state.inflight === 0) { stop('next bet ' + idr(bet.amount) + ' could pass stop-loss'); break; }
        await sleep(20);
        continue;
      }
      if (isSim()) {
        if (bet.amount > state.simBalance) { stop('not enough simulation balance'); break; }
        state.simBalance = round2(state.simBalance - bet.amount); // reserve while in flight
      }

      let r = null;
      state.inflight++;
      try {
        const t0 = performance.now();
        r = await placeBet(bet);
        state.rttSum += performance.now() - t0;
        state.rttCount++;
        state.errors = 0;
      } catch (e) {
        r = null;
        log('Error: ' + e.message, 'err');
      }
      state.inflight--;

      if (!r) {
        if (isSim()) state.simBalance = round2(state.simBalance + bet.amount); // give the reserve back
        state.errors++;
        if (cfg.maxErrors > 0 && state.errors >= cfg.maxErrors) {
          stop(`${cfg.maxErrors} error${cfg.maxErrors > 1 ? 's' : ''} in a row`);
          break;
        }
        await sleep(2000);
        continue;
      }
      if (isSim()) state.simBalance = round2(state.simBalance + r.payout);

      // Always record the result, even if STOP was pressed meanwhile — the bet happened.
      record(r, bet);
      afterResult(r.won);
      render();

      if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) { stop('profit target reached'); break; }
    }
  }

  async function run() {
    if (state.inflight > 0) return log('Wait for pending bets to finish', 'warn');
    readForm();
    cfg.parallel = Math.floor(cfg.parallel) || 1;
    cfg.maxErrors = Math.max(0, Math.floor(cfg.maxErrors));
    if (isAcund() && cfg.parallel > 1) {
      cfg.parallel = 1;
      log('Acund 1.48x needs each result first: Bets at once set to 1', 'warn');
    }
    saveCfg();
    writeForm();
    const problem = validate();
    if (problem) return log(problem, 'err');

    // Rate: manual if set, otherwise Stake's current rate (refreshed now).
    if (cfg.idrRate <= 0) await refreshRate(true);
    state.rate = currentRate();
    if (!isSim() && !(state.rate > 0))
      return log('No IDR rate: enter "IDR per 1 ' + coinName() + '" manually', 'err');

    if (!isAcund() && (cfg.chance < 0.01 || cfg.chance > 98))
      log('Note: Stake dice may reject chances outside about 0.01–98%', 'warn');

    Object.assign(state, {
      running: true, bets: 0, wins: 0, losses: 0, inflight: 0,
      profit: 0, wagered: 0, streak: 0, errors: 0,
      customBet: cfg.baseBet, acund: { step: 0, base: cfg.baseBet },
      simBalance: cfg.simBalance, startedAt: performance.now(),
      rttSum: 0, rttCount: 0, nextSlot: 0,
    });

    const what = isAcund()
      ? 'Acund 1.48x'
      : `${cfg.condition} ${fmt(cfg.target, 4)} (${fmt(cfg.chance, 4)}%, x${fmt(multiplierFor(cfg.chance), 4)})`;
    const rateTxt = state.rate > 0 ? ` | 1 ${coinName()} = ${idr(state.rate)}` : '';
    log(`Started — ${isSim() ? 'SIMULATION' : 'REAL'}, ${what}${rateTxt}`, 'info');
    render();

    const workers = [];
    for (let i = 0; i < cfg.parallel; i++) workers.push(worker());
    await Promise.all(workers);

    stop('max number of bets reached'); // only logs if nothing else stopped it
    if (isSim()) { cfg.simBalance = state.simBalance; saveCfg(); }
    saveSess();
    log('All bets finished', 'info');
    writeForm();
    render();
  }

  /* ------------------------------------------------------------------ *
   * 6. UI PANEL
   * ------------------------------------------------------------------ */

  // [key, label, type, options, show]  show: { mode: 'sim'|'real', strat: 'custom'|'acund' }
  const FIELDS = [
    ['mode', 'Mode', 'select', ['simulation', 'real']],
    ['simBalance', 'Simulation balance (IDR)', 'number', null, { mode: 'sim' }],
    ['token', 'API token (blank = use login)', 'password'],
    ['currency', 'Wallet coin (usdt, trx…)', 'text'],
    ['idrRate', 'IDR per 1 coin (0 = Stake rate)', 'number'],
    ['rateInfo', 'Stake rate', 'info'],
    ['strategy', 'Strategy', 'select', [['custom', 'Custom'], ['acund148', 'Acund 1.48x']]],
    ['baseBet', 'Base bet (IDR)', 'number'],
    ['baseCoin', '↳ converted', 'info'],
    ['condition', 'Roll', 'select', ['above', 'below']],
    ['target', 'Target number', 'number', null, { strat: 'custom' }],
    ['chance', 'Win chance %', 'number', null, { strat: 'custom' }],
    ['multiplier', 'Payout', 'info', null, { strat: 'custom' }],
    ['acundInfo', 'Steps', 'info', null, { strat: 'acund' }],
    ['onWin', 'On win', 'select', ['reset', 'increase'], { strat: 'custom' }],
    ['onWinPct', '↳ increase by %', 'number', null, { strat: 'custom' }],
    ['onLoss', 'On loss', 'select', ['reset', 'increase'], { strat: 'custom' }],
    ['onLossPct', '↳ increase by %', 'number', null, { strat: 'custom' }],
    ['stopProfit', 'Stop at profit (IDR, 0 = off)', 'number'],
    ['stopLoss', 'Stop-loss (IDR)', 'number'],
    ['maxBet', 'Max single bet (IDR, 0 = off)', 'number'],
    ['maxBets', 'Max bets (0 = no limit)', 'number'],
    ['maxSpeed', 'Max speed, bets/s (0 = no limit)', 'number'],
    ['parallel', 'Bets at once (1 = wait)', 'number', null, { strat: 'custom' }],
    ['maxErrors', 'Stop after errors in a row (0 = never)', 'number'],
  ];
  const INPUTS = FIELDS.filter((f) => f[2] !== 'info');

  GM_addStyle(`
    #dab-panel{position:fixed;right:10px;bottom:10px;z-index:2147483647;width:min(320px,92vw);
      max-height:85vh;overflow:auto;background:#1a2c38;color:#d5dceb;border:1px solid #2f4553;
      border-radius:10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px #0008}
    #dab-panel.min .dab-body{display:none}
    #dab-head{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;
      background:#213743;border-radius:10px 10px 0 0;cursor:grab;font-weight:600;
      touch-action:none;user-select:none;-webkit-user-select:none}
    #dab-head.dragging{cursor:grabbing}
    #dab-graphhead{display:flex;justify-content:space-between;align-items:center;margin:4px 0 2px}
    #dab-graphhead span{color:#b1bad3}
    #dab-reset{height:22px;padding:0 8px;font-size:11px;color:#b1bad3;border:1px solid #2f4553;
      background:#0f212e;border-radius:4px;cursor:pointer}
    #dab-sessprofit{font-size:18px;font-weight:700;margin-bottom:6px}
    #dab-graphbox{position:relative;height:140px;background:#0f212e;border-radius:6px}
    #dab-graph{width:100%;height:100%;display:block;touch-action:none}
    #dab-tip{position:absolute;top:6px;left:6px;display:none;background:#213743;border:1px solid #2f4553;
      border-radius:4px;padding:2px 6px;font-size:11px;pointer-events:none;white-space:nowrap}
    .dab-body{padding:8px 10px}
    .dab-row{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
    .dab-row label{flex:1;color:#b1bad3}
    .dab-row input,.dab-row select{width:125px;background:#0f212e;color:#fff;border:1px solid #2f4553;
      border-radius:4px;padding:3px 5px;font-size:12px}
    .dab-row .dab-info{max-width:170px;text-align:right;color:#fff;font-weight:600}
    #dab-btn{width:100%;margin:8px 0;padding:8px;border:0;border-radius:6px;font-weight:700;
      cursor:pointer;background:#1fff20;color:#05080a}
    #dab-btn.stop{background:#ed4163;color:#fff}
    #dab-stats{display:grid;grid-template-columns:1fr 1fr;gap:2px 10px;margin:6px 0}
    #dab-stats .full{grid-column:1/3}
    #dab-log{background:#0f212e;border-radius:6px;padding:6px;height:140px;overflow:auto;
      font:11px/1.35 ui-monospace,monospace}
    #dab-log .win{color:#1fff20} #dab-log .loss{color:#ed4163}
    #dab-log .err{color:#ff9f43} #dab-log .warn{color:#feca57} #dab-log .info{color:#54a0ff}
    .dab-mode{font-size:10px;padding:1px 6px;border-radius:8px;margin-left:6px;background:#54a0ff;color:#05080a}
    .dab-mode.real{background:#ed4163;color:#fff}
  `);

  const optionHtml = (o) => {
    const [value, label] = Array.isArray(o) ? o : [o, o];
    return `<option value="${value}">${label}</option>`;
  };

  const panel = document.createElement('div');
  panel.id = 'dab-panel';
  panel.innerHTML = `
    <div id="dab-head" title="Drag to move, tap to collapse"><span><span style="color:#7a8ea0;margin-right:4px">⠿</span>Originals Elevated<span id="dab-modetag" class="dab-mode"></span></span>
      <span id="dab-toggle">–</span></div>
    <div class="dab-body">
      ${FIELDS.map(([key, label, type, opts, show]) => `
        <div class="dab-row" data-mode="${(show && show.mode) || ''}" data-strat="${(show && show.strat) || ''}">
          <label for="dab-${key}">${label}</label>
          ${type === 'select'
            ? `<select id="dab-${key}">${opts.map(optionHtml).join('')}</select>`
            : type === 'info'
              ? `<span id="dab-${key}" class="dab-info"></span>`
              : `<input id="dab-${key}" type="${type}" step="any" autocomplete="off">`}
        </div>`).join('')}
      <button id="dab-btn">START</button>
      <div id="dab-graphhead"><span>Profit (since reset)</span><button id="dab-reset" title="Clear graph and stats">↻ Reset</button></div>
      <div id="dab-sessprofit">Rp 0</div>
      <div id="dab-graphbox"><canvas id="dab-graph"></canvas><div id="dab-tip"></div></div>
      <div id="dab-stats"></div>
      <div id="dab-log"></div>
    </div>`;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#dab-' + id);

  function writeForm() {
    for (const [key] of INPUTS) $(key).value = cfg[key];
    updateMultiplier();
    updateVisibility();
    updateConversions();
  }

  function readForm() {
    for (const [key, , type] of INPUTS) {
      const v = $(key).value;
      cfg[key] = type === 'number' ? (parseFloat(v) || 0) : v;
    }
    // Target is the source of truth; chance follows it.
    cfg.target = round4(cfg.target);
    cfg.chance = chanceFromTarget(cfg.condition, cfg.target);
  }

  // Keep target, chance and payout in sync while typing.
  function syncFrom(key) {
    const cond = $('condition').value;
    if (key === 'target') {
      const t = parseFloat($('target').value);
      if (isFinite(t)) $('chance').value = chanceFromTarget(cond, t);
    } else {
      // chance typed, or roll direction flipped → keep chance, move target
      const c = parseFloat($('chance').value);
      if (isFinite(c)) $('target').value = targetFromChance(cond, c);
    }
    updateMultiplier();
  }

  function updateMultiplier() {
    const c = parseFloat($('chance').value);
    $('multiplier').textContent = c > 0 && c <= 100 ? 'x' + fmt(multiplierFor(c), 4) : '–';
  }

  // Live IDR → coin conversion next to the base bet, and the rate in use.
  function updateConversions() {
    const coin = ($('currency').value || '').trim().toUpperCase() || 'COIN';
    const manual = parseFloat($('idrRate').value) || 0;
    const rate = manual > 0 ? manual : state.stakeRate;
    $('rateInfo').textContent = state.stakeRate > 0
      ? `1 ${coin} = ${idr(state.stakeRate)}${manual > 0 ? ' (using manual)' : ''}`
      : (manual > 0 ? 'using manual rate' : 'not loaded');
    const base = parseFloat($('baseBet').value) || 0;
    $('baseCoin').textContent = rate > 0 ? `≈ ${fmt(toCoin(base, rate))} ${coin}` : '–';
    $('acundInfo').textContent = ACUND_STEPS
      .map((s, i) => `${i + 1}) ${s.factor}×B @x${fmt(multiplierFor(s.chance), 4)}`).join('  ');
  }

  function updateVisibility() {
    const mode = $('mode').value === 'simulation' ? 'sim' : 'real';
    const strat = $('strategy').value === 'acund148' ? 'acund' : 'custom';
    panel.querySelectorAll('.dab-row').forEach((row) => {
      const m = row.dataset.mode, s = row.dataset.strat;
      row.style.display = (!m || m === mode) && (!s || s === strat) ? '' : 'none';
    });
    const tag = $('modetag');
    tag.textContent = mode === 'sim' ? 'SIM' : 'REAL';
    tag.classList.toggle('real', mode === 'real');
  }

  function render() {
    const btn = $('btn');
    btn.textContent = state.running ? 'STOP' : 'START';
    btn.classList.toggle('stop', state.running);
    for (const [key] of INPUTS) $(key).disabled = state.running;

    const sim = isSim();
    const secs = state.startedAt ? (performance.now() - state.startedAt) / 1000 : 0;
    const speed = secs > 0 ? (state.bets / secs).toFixed(1) : '0';
    const ping = state.rttCount ? Math.round(state.rttSum / state.rttCount) + ' ms' : '–';
    const rate = state.rate || currentRate();
    const inCoin = (n) => (rate > 0 ? ` (${signed(fmt(toCoin(n, rate)), n)} ${coinName()})` : '');

    if (sim && state.startedAt) $('simBalance').value = state.simBalance;

    let next = '–';
    if (state.startedAt) {
      const b = planNext();
      next = `${idr(b.amount)} @x${fmt(b.mult, 4)}` + (b.step ? ` (step ${b.step}, base ${idr(state.acund.base)})` : '');
    }

    const sp = $('sessprofit');
    sp.textContent = signed(idr(sess.profit), sess.profit) + (sim ? '' : inCoin(sess.profit));
    sp.style.color = sess.profit >= 0 ? '#1fff20' : '#ed4163';

    $('stats').innerHTML = `
      <span>Bets: ${sess.bets}</span><span>Streak: ${state.streak}</span>
      <span style="color:#1fff20">Wins: ${sess.wins}</span><span style="color:#ed4163">Losses: ${sess.losses}</span>
      <span>Speed: ${speed} bets/s</span><span>Avg reply: ${ping}</span>
      <span class="full">Wagered: ${idr(sess.wagered)}</span>
      <span class="full">This run: ${signed(idr(state.profit), state.profit)} in ${state.bets} bets</span>
      <span class="full">Next: ${next}</span>
      ${sim ? `<span class="full">Sim balance: ${idr(state.startedAt ? state.simBalance : cfg.simBalance)}</span>` : ''}`;

    drawGraphSoon();
  }

  /* ---------- PnL graph (green above 0, red below, like Stake's live stats) ---------- */

  let graphHover = null, lastGraphDraw = 0, graphTimer = null;

  function drawGraphSoon() {
    const now = performance.now();
    if (now - lastGraphDraw > 100) { lastGraphDraw = now; drawGraph(); return; }
    if (!graphTimer) graphTimer = setTimeout(() => { graphTimer = null; lastGraphDraw = performance.now(); drawGraph(); }, 120);
  }

  function drawGraph() {
    const cv = $('graph');
    const W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return; // panel collapsed
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    }
    const x = cv.getContext('2d');
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, W, H);

    const pts = sess.pts;
    const last = pts[pts.length - 1][0] || 1;
    let mn = 0, mx = 0;
    for (const p of pts) { if (p[1] < mn) mn = p[1]; if (p[1] > mx) mx = p[1]; }
    const pad = 8, range = (mx - mn) || 1;
    const X = (b) => pad + (b / last) * (W - 2 * pad);
    const Y = (v) => pad + ((mx - v) * (H - 2 * pad)) / range;
    const zero = Y(0);

    const line = () => {
      x.beginPath();
      pts.forEach((p, i) => (i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1]))));
    };
    const area = () => { line(); x.lineTo(X(pts[pts.length - 1][0]), zero); x.lineTo(X(0), zero); x.closePath(); };

    [[0, zero, 'rgba(31,255,32,0.18)', '#1fff20'], [zero, H, 'rgba(237,65,99,0.20)', '#ed4163']]
      .forEach(([y0, y1, fill, stroke]) => {
        x.save();
        x.beginPath(); x.rect(0, y0, W, y1 - y0); x.clip();
        area(); x.fillStyle = fill; x.fill();
        line(); x.strokeStyle = stroke; x.lineWidth = 2; x.lineJoin = 'round'; x.lineCap = 'round'; x.stroke();
        x.restore();
      });

    x.strokeStyle = '#557086'; x.lineWidth = 1; x.setLineDash([4, 4]);
    x.beginPath(); x.moveTo(0, zero); x.lineTo(W, zero); x.stroke(); x.setLineDash([]);

    const tip = $('tip');
    if (graphHover != null && pts.length > 1) {
      const p = pts[Math.min(graphHover, pts.length - 1)];
      x.strokeStyle = '#b1bad3'; x.beginPath(); x.moveTo(X(p[0]), 0); x.lineTo(X(p[0]), H); x.stroke();
      x.beginPath(); x.arc(X(p[0]), Y(p[1]), 4, 0, Math.PI * 2);
      x.fillStyle = p[1] >= 0 ? '#1fff20' : '#ed4163'; x.fill();
      x.lineWidth = 2; x.strokeStyle = '#0f212e'; x.stroke();
      tip.style.display = 'block';
      tip.textContent = `Bet #${p[0]}  ${signed(idr(p[1]), p[1])}`;
      tip.style.color = p[1] >= 0 ? '#1fff20' : '#ed4163';
    } else {
      tip.style.display = 'none';
    }
  }

  function graphPointer(e) {
    const r = $('graph').getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left - 8) / (r.width - 16)));
    const pts = sess.pts, target = frac * (pts[pts.length - 1][0] || 0);
    let lo = 0, hi = pts.length - 1; // nearest point by bet number
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid][0] < target) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(pts[lo - 1][0] - target) < Math.abs(pts[lo][0] - target)) lo--;
    graphHover = lo;
    drawGraph();
  }

  function log(msg, cls = '') {
    const box = $('log');
    const line = document.createElement('div');
    line.className = cls;
    line.textContent = new Date().toLocaleTimeString() + ' ' + msg;
    box.prepend(line);
    while (box.childElementCount > 50) box.lastChild.remove();
  }

  $('btn').addEventListener('click', () => (state.running ? stop('by user') : run()));
  function toggleMin() {
    panel.classList.toggle('min');
    $('toggle').textContent = panel.classList.contains('min') ? '+' : '–';
    if (!panel.classList.contains('min')) drawGraph();
  }

  // --- Movable panel: drag the title bar; a quick tap still collapses/opens it ---
  function placePanel(left, top) {
    const w = panel.offsetWidth, headH = $('head').offsetHeight || 36;
    left = Math.max(0, Math.min(left, window.innerWidth - w));
    top = Math.max(0, Math.min(top, window.innerHeight - headH));
    Object.assign(panel.style, {
      left: left + 'px', top: top + 'px', right: 'auto', bottom: 'auto',
      maxHeight: Math.max(120, window.innerHeight - top - 8) + 'px',
    });
  }

  const head = $('head');
  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    const r = panel.getBoundingClientRect();
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, moved: false };
    head.setPointerCapture(e.pointerId);
  });
  head.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    drag.moved = true;
    head.classList.add('dragging');
    placePanel(drag.left + dx, drag.top + dy);
    e.preventDefault();
  });
  head.addEventListener('pointerup', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    head.classList.remove('dragging');
    if (moved) {
      const r = panel.getBoundingClientRect();
      GM_setValue('pos', { left: r.left, top: r.top });
    } else {
      toggleMin();
    }
  });
  head.addEventListener('pointercancel', () => { drag = null; head.classList.remove('dragging'); });

  window.addEventListener('resize', () => {
    const pos = GM_getValue('pos', null);
    if (pos) placePanel(pos.left, pos.top);
    drawGraph();
  });

  // --- Graph: hover / hold to read, Reset to clear ---
  const cvs = $('graph');
  cvs.addEventListener('pointermove', graphPointer);
  cvs.addEventListener('pointerdown', graphPointer);
  cvs.addEventListener('pointerleave', () => { graphHover = null; drawGraph(); });
  cvs.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') { graphHover = null; drawGraph(); } });
  $('reset').addEventListener('click', () => {
    sess = NEW_SESSION();
    saveSess();
    graphHover = null;
    log('Graph and stats reset', 'info');
    render();
  });
  $('target').addEventListener('input', () => syncFrom('target'));
  $('chance').addEventListener('input', () => syncFrom('chance'));
  $('condition').addEventListener('change', () => syncFrom('condition'));
  $('baseBet').addEventListener('input', updateConversions);
  $('idrRate').addEventListener('input', updateConversions);
  $('currency').addEventListener('change', () => { readForm(); saveCfg(); refreshRate(false); });
  $('mode').addEventListener('change', updateVisibility);
  $('strategy').addEventListener('change', updateVisibility);
  panel.addEventListener('change', () => { if (!state.running) { readForm(); saveCfg(); render(); } });

  // Settings saved by older versions: make target/chance consistent.
  if (!('target' in GM_getValue('cfg', {}))) cfg.target = targetFromChance(cfg.condition, cfg.chance);
  cfg.chance = chanceFromTarget(cfg.condition, cfg.target);

  const savedPos = GM_getValue('pos', null);
  if (savedPos) placePanel(savedPos.left, savedPos.top);

  writeForm();
  render();
  log(`Ready (${isSim() ? 'simulation' : 'real'} mode). Amounts are in IDR.`, 'info');
  refreshRate(false);
})();
