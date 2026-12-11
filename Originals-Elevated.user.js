// ==UserScript==
// @name         Originals Elevated
// @namespace    originals-elevated
// @version      0.3.0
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
  const REST_API = location.origin + '/_api/casino/dice/roll';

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

  const DEFAULTS = {
    token: '',          // blank = use your logged-in session cookie
    currency: 'trx',
    baseBet: 0,         // 0 = free test bets
    chance: 49.5,       // win chance in %
    condition: 'above', // roll over / under
    onWin: 'reset',
    onWinPct: 0,
    onLoss: 'reset',
    onLossPct: 100,
    stopProfit: 0,      // 0 = off
    stopLoss: 0,        // required for real-money bets
    maxBet: 0,          // 0 = off
    maxBets: 0,         // 0 = no limit
    delay: 0,           // ms between bets (0 = as fast as Stake answers)
    parallel: 1,        // bets in flight at once (1 = wait for each result)
    endpoint: 'graphql',// 'graphql' or 'rest'
  };

  let cfg = Object.assign({}, DEFAULTS, GM_getValue('cfg', {}));
  const saveCfg = () => GM_setValue('cfg', cfg);

  const state = {
    running: false, bets: 0, wins: 0, losses: 0, inflight: 0,
    startedAt: 0, rttSum: 0, rttCount: 0, lastRender: 0,
    profit: 0, wagered: 0, bet: 0, streak: 0, errors: 0,
  };

  /* ------------------------------------------------------------------ *
   * 2. HELPERS
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round8 = (n) => Math.round(n * 1e8) / 1e8;
  const round2 = (n) => Math.round(n * 100) / 100;
  const fmt = (n) => {
    const s = Number(n).toFixed(8).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  };
  const rid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')).join('');

  function getToken() {
    if (cfg.token.trim()) return cfg.token.trim();
    const m = document.cookie.match(/(?:^|;\s*)session=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /* ------------------------------------------------------------------ *
   * 3. API CALL — one dice roll
   * ------------------------------------------------------------------ */

  function errorText(json, res) {
    return (json && (
      (json.errors && json.errors[0] && json.errors[0].message) ||
      (json.error && (json.error.message || json.error)) ||
      json.message
    )) || ('HTTP ' + res.status);
  }

  async function roll(amount) {
    const token = getToken();
    if (!token) throw new Error('No token: log in, or paste your API token');

    // "above": win if result > target  → target = 100 - chance
    // "below": win if result < target  → target = chance
    const target = cfg.condition === 'above'
      ? round2(100 - cfg.chance)
      : round2(cfg.chance);

    const vars = {
      amount, target,
      condition: cfg.condition,
      currency: cfg.currency.trim().toLowerCase(),
      identifier: rid(),
    };

    // Two routes to the same dice roll. "rest" is lighter; "graphql" is what the site uses.
    const useRest = cfg.endpoint === 'rest';
    const res = await fetch(useRest ? REST_API : API, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-access-token': token },
      body: JSON.stringify(useRest ? vars : { query: DICE_MUTATION, variables: vars }),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json || (json.errors && json.errors.length)) throw new Error(errorText(json, res));

    const d = json.diceRoll || (json.data && json.data.diceRoll);
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    return d;
  }

  /* ------------------------------------------------------------------ *
   * 4. MAIN LOOP — strategy lives here
   * ------------------------------------------------------------------ */

  function validate() {
    if (!cfg.currency.trim()) return 'Set a currency';
    if (!(cfg.chance >= 0.01 && cfg.chance <= 98)) return 'Win chance must be 0.01–98';
    if (cfg.baseBet < 0) return 'Base bet cannot be negative';
    if (cfg.baseBet > 0 && !(cfg.stopLoss > 0))
      return 'Set a stop-loss before betting real money';
    if (!(cfg.parallel >= 1 && cfg.parallel <= 10)) return 'Bets at once must be 1–10';
    if (cfg.parallel > 1 && (cfg.onWin !== 'reset' || cfg.onLoss !== 'reset'))
      return 'Bets at once > 1 only works with a fixed bet (On win/On loss = reset)';
    return '';
  }

  function nextBet(won) {
    const mode = won ? cfg.onWin : cfg.onLoss;
    const pct = won ? cfg.onWinPct : cfg.onLossPct;
    return mode === 'increase'
      ? round8(state.bet * (1 + pct / 100))
      : cfg.baseBet;
  }

  function stop(reason) {
    const wasRunning = state.running;
    state.running = false;
    if (wasRunning && reason) log('Stopped: ' + reason, 'warn');
    render();
  }

  function record(r) {
    const won = r.payoutMultiplier > 0;
    const net = r.payout - r.amount;
    state.bets++;
    state.wagered = round8(state.wagered + r.amount);
    state.profit = round8(state.profit + net);

    if (won) { state.wins++; state.streak = state.streak > 0 ? state.streak + 1 : 1; }
    else     { state.losses++; state.streak = state.streak < 0 ? state.streak - 1 : -1; }

    const result = r.state && r.state.result != null ? r.state.result.toFixed(2) : '?';
    log(`#${state.bets} ${won ? 'WIN ' : 'LOSS'} roll ${result} | bet ${fmt(r.amount)} | ${net >= 0 ? '+' : ''}${fmt(net)}`,
        won ? 'win' : 'loss');
    return won;
  }

  // One worker = one bet at a time. "Bets at once" runs several workers together.
  async function worker() {
    while (state.running) {
      if (cfg.maxBets > 0 && state.bets + state.inflight >= cfg.maxBets) break;

      const amount = state.bet;

      // Safety checks BEFORE placing the bet.
      // Bets still waiting for an answer are counted as if they all lose,
      // so the stop-loss holds even with several bets in flight.
      if (cfg.maxBet > 0 && amount > cfg.maxBet) {
        stop('next bet ' + fmt(amount) + ' is above max bet'); break;
      }
      if (cfg.baseBet > 0 && state.profit - (state.inflight + 1) * amount < -cfg.stopLoss) {
        if (state.inflight === 0) { stop('next bet could pass stop-loss'); break; }
        await sleep(20); // wait for pending results, then check again
        continue;
      }

      state.inflight++;
      let r;
      try {
        const t0 = performance.now();
        r = await roll(amount);
        state.rttSum += performance.now() - t0;
        state.rttCount++;
        state.errors = 0;
      } catch (e) {
        state.inflight--;
        state.errors++;
        log('Error: ' + e.message, 'err');
        if (state.errors >= 3) { stop('3 errors in a row'); break; }
        await sleep(2000);
        continue;
      }
      state.inflight--;

      // Always record the result, even if STOP was pressed meanwhile — the bet happened.
      const won = record(r);
      if (cfg.parallel === 1) state.bet = nextBet(won);
      renderSoon();

      if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) { stop('profit target reached'); break; }

      // No timer at all when delay is 0 (timers get slowed down in background tabs)
      if (cfg.delay > 0) await sleep(cfg.delay);
    }
  }

  async function run() {
    if (state.inflight > 0) return log('Wait for pending bets to finish', 'warn');
    readForm();
    cfg.parallel = Math.floor(cfg.parallel) || 1;
    saveCfg();
    const problem = validate();
    if (problem) return log(problem, 'err');

    Object.assign(state, {
      running: true, bets: 0, wins: 0, losses: 0, inflight: 0,
      startedAt: performance.now(), rttSum: 0, rttCount: 0,
      profit: 0, wagered: 0, streak: 0, errors: 0, bet: cfg.baseBet,
    });
    log(`Started (${cfg.parallel} bet${cfg.parallel > 1 ? 's' : ''} at once)`, 'info');
    render();

    const workers = [];
    for (let i = 0; i < cfg.parallel; i++) workers.push(worker());
    await Promise.all(workers);

    stop('max number of bets reached'); // only logs if nothing else stopped it
    log('All bets finished', 'info');
    render();
  }

  /* ------------------------------------------------------------------ *
   * 5. UI PANEL
   * ------------------------------------------------------------------ */

  const FIELDS = [
    ['token', 'API token (blank = use login)', 'password'],
    ['currency', 'Currency (trx, usdt, btc…)', 'text'],
    ['baseBet', 'Base bet (0 = test mode)', 'number'],
    ['chance', 'Win chance %', 'number'],
    ['condition', 'Roll', 'select', ['above', 'below']],
    ['onWin', 'On win', 'select', ['reset', 'increase']],
    ['onWinPct', '↳ increase by %', 'number'],
    ['onLoss', 'On loss', 'select', ['reset', 'increase']],
    ['onLossPct', '↳ increase by %', 'number'],
    ['stopProfit', 'Stop at profit (0 = off)', 'number'],
    ['stopLoss', 'Stop-loss amount', 'number'],
    ['maxBet', 'Max single bet (0 = off)', 'number'],
    ['maxBets', 'Max bets (0 = no limit)', 'number'],
    ['delay', 'Delay between bets (ms)', 'number'],
    ['parallel', 'Bets at once (1 = wait)', 'number'],
    ['endpoint', 'API route', 'select', ['graphql', 'rest']],
  ];

  GM_addStyle(`
    #dab-panel{position:fixed;right:10px;bottom:10px;z-index:2147483647;width:min(310px,92vw);
      max-height:85vh;overflow:auto;background:#1a2c38;color:#d5dceb;border:1px solid #2f4553;
      border-radius:10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px #0008}
    #dab-panel.min .dab-body{display:none}
    #dab-head{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;
      background:#213743;border-radius:10px 10px 0 0;cursor:pointer;font-weight:600}
    .dab-body{padding:8px 10px}
    .dab-row{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
    .dab-row label{flex:1;color:#b1bad3}
    .dab-row input,.dab-row select{width:120px;background:#0f212e;color:#fff;border:1px solid #2f4553;
      border-radius:4px;padding:3px 5px;font-size:12px}
    #dab-btn{width:100%;margin:8px 0;padding:8px;border:0;border-radius:6px;font-weight:700;
      cursor:pointer;background:#1fff20;color:#05080a}
    #dab-btn.stop{background:#ed4163;color:#fff}
    #dab-stats{display:grid;grid-template-columns:1fr 1fr;gap:2px 10px;margin:6px 0}
    #dab-log{background:#0f212e;border-radius:6px;padding:6px;height:140px;overflow:auto;
      font:11px/1.35 ui-monospace,monospace}
    #dab-log .win{color:#1fff20} #dab-log .loss{color:#ed4163}
    #dab-log .err{color:#ff9f43} #dab-log .warn{color:#feca57} #dab-log .info{color:#54a0ff}
  `);

  const panel = document.createElement('div');
  panel.id = 'dab-panel';
  panel.innerHTML = `
    <div id="dab-head"><span>🎲 Originals Elevated</span><span id="dab-toggle">–</span></div>
    <div class="dab-body">
      ${FIELDS.map(([key, label, type, opts]) => `
        <div class="dab-row"><label for="dab-${key}">${label}</label>
          ${type === 'select'
            ? `<select id="dab-${key}">${opts.map((o) => `<option value="${o}">${o}</option>`).join('')}</select>`
            : `<input id="dab-${key}" type="${type}" step="any" autocomplete="off">`}
        </div>`).join('')}
      <button id="dab-btn">START</button>
      <div id="dab-stats"></div>
      <div id="dab-log"></div>
    </div>`;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#dab-' + id);

  function writeForm() {
    for (const [key] of FIELDS) $(key).value = cfg[key];
  }

  function readForm() {
    for (const [key, , type] of FIELDS) {
      const v = $(key).value;
      cfg[key] = type === 'number' ? (parseFloat(v) || 0) : v;
    }
  }

  function render() {
    const btn = $('btn');
    btn.textContent = state.running ? 'STOP' : 'START';
    btn.classList.toggle('stop', state.running);
    for (const [key] of FIELDS) $(key).disabled = state.running;

    const cur = (cfg.currency || '').toUpperCase();
    const secs = state.startedAt ? (performance.now() - state.startedAt) / 1000 : 0;
    const speed = secs > 0 ? (state.bets / secs).toFixed(1) : '0';
    const ping = state.rttCount ? Math.round(state.rttSum / state.rttCount) : '–';
    $('stats').innerHTML = `
      <span>Bets: ${state.bets}</span><span>Streak: ${state.streak}</span>
      <span>Wins: ${state.wins}</span><span>Losses: ${state.losses}</span>
      <span>Wagered: ${fmt(state.wagered)}</span><span>Next bet: ${fmt(state.bet)}</span>
      <span>Speed: ${speed} bets/s</span><span>Avg reply: ${ping} ms</span>
      <span style="grid-column:1/3;color:${state.profit >= 0 ? '#1fff20' : '#ed4163'}">
        Profit: ${state.profit >= 0 ? '+' : ''}${fmt(state.profit)} ${cur}</span>`;
  }

  // Redraw at most ~6 times a second while betting, so the page stays light.
  function renderSoon() {
    const now = performance.now();
    if (now - state.lastRender > 150) { state.lastRender = now; render(); }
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
  panel.querySelector('#dab-head').addEventListener('click', () => {
    panel.classList.toggle('min');
    $('toggle').textContent = panel.classList.contains('min') ? '+' : '–';
  });
  panel.addEventListener('change', () => { if (!state.running) { readForm(); saveCfg(); } });

  writeForm();
  render();
  log('Ready. Tip: test with base bet 0 first.', 'info');
})();
