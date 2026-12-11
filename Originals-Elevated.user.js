// ==UserScript==
// @name         Originals Elevated
// @namespace    originals-elevated
// @version      0.5.0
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

  const DEFAULTS = {
    mode: 'simulation',   // 'simulation' (real 0-value bets, fake credit) or 'real'
    token: '',            // blank = use your logged-in session cookie
    currency: 'trx',
    simBalance: 10000000, // simulation credit
    baseBet: 0,
    condition: 'above',   // roll over / under
    target: 50.5,
    chance: 49.5,         // win chance in % (always kept in sync with target)
    onWin: 'reset',
    onWinPct: 0,
    onLoss: 'reset',
    onLossPct: 100,
    stopProfit: 0,        // 0 = off
    stopLoss: 0,          // required for real-money bets
    maxBet: 0,            // 0 = off
    maxBets: 0,           // 0 = no limit
    maxSpeed: 7,          // bets per second (0 = no limit)
    parallel: 1,          // bets in flight at once (1 = wait for each result)
    maxErrors: 3,         // stop after this many errors in a row (0 = never stop)
  };

  let cfg = Object.assign({}, DEFAULTS, GM_getValue('cfg', {}));
  const saveCfg = () => GM_setValue('cfg', cfg);

  const state = {
    running: false, bets: 0, wins: 0, losses: 0, inflight: 0,
    profit: 0, wagered: 0, bet: 0, streak: 0, errors: 0,
    simBalance: 0, startedAt: 0, rttSum: 0, rttCount: 0, nextSlot: 0,
  };

  const isSim = () => cfg.mode === 'simulation';

  /* ------------------------------------------------------------------ *
   * 2. HELPERS
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round8 = (n) => Math.round(n * 1e8) / 1e8;
  const round4 = (n) => Math.round(n * 1e4) / 1e4;
  const fmt = (n, d = 8) => {
    const s = Number(n).toFixed(d).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  };
  const rid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, '0')).join('');

  // above: win if result > target → chance = 100 - target
  // below: win if result < target → chance = target
  const chanceFromTarget = (cond, t) => round4(cond === 'above' ? 100 - t : t);
  const targetFromChance = (cond, c) => round4(cond === 'above' ? 100 - c : c);
  const multiplierFor = (chance) => Math.floor((99 / chance) * 1e4) / 1e4; // 1% house edge

  function getToken() {
    if (cfg.token.trim()) return cfg.token.trim();
    const m = document.cookie.match(/(?:^|;\s*)session=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : '';
  }

  /* ------------------------------------------------------------------ *
   * 3. ROLLS — real (Stake API) and simulated
   * ------------------------------------------------------------------ */

  function errorText(json, res) {
    return (json && (
      (json.errors && json.errors[0] && json.errors[0].message) ||
      (json.error && (json.error.message || json.error)) ||
      json.message
    )) || ('HTTP ' + res.status);
  }

  async function realRoll(amount) {
    const token = getToken();
    if (!token) throw new Error('No token: log in, or paste your API token');

    const res = await fetch(API, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'x-access-token': token },
      body: JSON.stringify({
        query: DICE_MUTATION,
        variables: {
          amount,
          target: cfg.target,
          condition: cfg.condition,
          currency: cfg.currency.trim().toLowerCase(),
          identifier: rid(),
        },
      }),
    });

    const json = await res.json().catch(() => null);
    if (!res.ok || !json || (json.errors && json.errors.length)) throw new Error(errorText(json, res));
    const d = json.data && json.data.diceRoll;
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    return d;
  }

  // Simulation: places a REAL 0-value bet on Stake (real result, real bet ID),
  // then works out what your simulated bet amount would have paid.
  async function simRoll(amount) {
    const d = await realRoll(0);
    const result = d.state && d.state.result;
    const won = result != null
      ? (cfg.condition === 'above' ? result > cfg.target : result < cfg.target)
      : d.payoutMultiplier > 0;
    const mult = won ? (d.payoutMultiplier > 0 ? d.payoutMultiplier : multiplierFor(cfg.chance)) : 0;
    return { id: d.id, amount, payout: round8(amount * mult), payoutMultiplier: mult, state: d.state };
  }

  /* ------------------------------------------------------------------ *
   * 4. MAIN LOOP — strategy lives here
   * ------------------------------------------------------------------ */

  function validate() {
    if (!(cfg.chance >= 0.0001 && cfg.chance <= 100))
      return 'Win chance must be 0.0001–100% (check target)';
    if (cfg.baseBet < 0) return 'Base bet cannot be negative';
    if (!(cfg.parallel >= 1 && cfg.parallel <= 10)) return 'Bets at once must be 1–10';
    if (cfg.parallel > 1 && (cfg.onWin !== 'reset' || cfg.onLoss !== 'reset'))
      return 'Bets at once > 1 only works with a fixed bet (On win/On loss = reset)';
    if (cfg.maxSpeed < 0) return 'Max speed cannot be negative';

    if (!cfg.currency.trim()) return 'Set a currency';
    if (isSim()) {
      if (cfg.baseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
    } else {
      if (cfg.baseBet > 0 && !(cfg.stopLoss > 0))
        return 'Set a stop-loss before betting real money';
    }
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

    const result = r.state && r.state.result != null ? fmt(r.state.result, 4) : '?';
    log(`#${state.bets} ${won ? 'WIN ' : 'LOSS'} roll ${result} | bet ${fmt(r.amount)} | ${net >= 0 ? '+' : ''}${fmt(net)}` +
        (r.id ? ` | id ${r.id}` : ''),
        won ? 'win' : 'loss');
    return won;
  }

  // Keeps the overall pace at "Max speed" bets per second, shared by all workers.
  async function pace() {
    if (cfg.maxSpeed > 0) {
      const gap = 1000 / cfg.maxSpeed;
      const now = performance.now();
      const at = Math.max(now, state.nextSlot);
      state.nextSlot = at + gap;
      if (at > now) await sleep(at - now);
    }
  }

  // One worker = one bet at a time. "Bets at once" runs several workers together.
  async function worker() {
    while (state.running) {
      if (cfg.maxBets > 0 && state.bets + state.inflight >= cfg.maxBets) break;

      await pace();
      if (!state.running) break;

      const amount = state.bet;

      // Safety checks BEFORE placing the bet.
      // Bets still waiting for an answer are counted as if they all lose,
      // so the stop-loss holds even with several bets in flight.
      if (cfg.maxBet > 0 && amount > cfg.maxBet) {
        stop('next bet ' + fmt(amount) + ' is above max bet'); break;
      }
      if (cfg.stopLoss > 0 && state.profit - (state.inflight + 1) * amount < -cfg.stopLoss) {
        if (state.inflight === 0) { stop('next bet could pass stop-loss'); break; }
        await sleep(20);
        continue;
      }

      if (isSim()) {
        if (amount > state.simBalance) { stop('not enough simulation balance'); break; }
        state.simBalance = round8(state.simBalance - amount); // reserve while in flight
      }

      let r = null;
      state.inflight++;
      try {
        const t0 = performance.now();
        r = isSim() ? await simRoll(amount) : await realRoll(amount);
        state.rttSum += performance.now() - t0;
        state.rttCount++;
        state.errors = 0;
      } catch (e) {
        r = null;
        log('Error: ' + e.message, 'err');
      }
      state.inflight--;

      if (!r) {
        if (isSim()) state.simBalance = round8(state.simBalance + amount); // give the reserve back
        state.errors++;
        if (cfg.maxErrors > 0 && state.errors >= cfg.maxErrors) {
          stop(`${cfg.maxErrors} error${cfg.maxErrors > 1 ? 's' : ''} in a row`);
          break;
        }
        await sleep(2000);
        continue;
      }
      if (isSim()) state.simBalance = round8(state.simBalance + r.payout);

      // Always record the result, even if STOP was pressed meanwhile — the bet happened.
      const won = record(r);
      if (cfg.parallel === 1) state.bet = nextBet(won);
      render();

      if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) { stop('profit target reached'); break; }
    }
  }

  async function run() {
    if (state.inflight > 0) return log('Wait for pending bets to finish', 'warn');
    readForm();
    cfg.parallel = Math.floor(cfg.parallel) || 1;
    cfg.maxErrors = Math.max(0, Math.floor(cfg.maxErrors));
    saveCfg();
    const problem = validate();
    if (problem) return log(problem, 'err');

    if (cfg.chance < 0.01 || cfg.chance > 98)
      log('Note: Stake dice may reject chances outside about 0.01–98%', 'warn');

    Object.assign(state, {
      running: true, bets: 0, wins: 0, losses: 0, inflight: 0,
      profit: 0, wagered: 0, streak: 0, errors: 0, bet: cfg.baseBet,
      simBalance: cfg.simBalance, startedAt: performance.now(),
      rttSum: 0, rttCount: 0, nextSlot: 0,
    });
    log(`Started — ${isSim() ? 'SIMULATION' : 'REAL'}, ${cfg.condition} ${fmt(cfg.target, 4)} ` +
        `(${fmt(cfg.chance, 4)}%, x${fmt(multiplierFor(cfg.chance), 4)})`, 'info');
    render();

    const workers = [];
    for (let i = 0; i < cfg.parallel; i++) workers.push(worker());
    await Promise.all(workers);

    stop('max number of bets reached'); // only logs if nothing else stopped it
    if (isSim()) { cfg.simBalance = state.simBalance; saveCfg(); }
    log('All bets finished', 'info');
    writeForm();
    render();
  }

  /* ------------------------------------------------------------------ *
   * 5. UI PANEL
   * ------------------------------------------------------------------ */

  // [key, label, type, options, showIn]  showIn: 'sim' | 'real' | undefined (both)
  const FIELDS = [
    ['mode', 'Mode', 'select', ['simulation', 'real']],
    ['simBalance', 'Simulation balance', 'number', null, 'sim'],
    ['token', 'API token (blank = use login)', 'password'],
    ['currency', 'Currency (trx, usdt, btc…)', 'text'],
    ['baseBet', 'Base bet', 'number'],
    ['condition', 'Roll', 'select', ['above', 'below']],
    ['target', 'Target number', 'number'],
    ['chance', 'Win chance %', 'number'],
    ['multiplier', 'Payout', 'info'],
    ['onWin', 'On win', 'select', ['reset', 'increase']],
    ['onWinPct', '↳ increase by %', 'number'],
    ['onLoss', 'On loss', 'select', ['reset', 'increase']],
    ['onLossPct', '↳ increase by %', 'number'],
    ['stopProfit', 'Stop at profit (0 = off)', 'number'],
    ['stopLoss', 'Stop-loss amount', 'number'],
    ['maxBet', 'Max single bet (0 = off)', 'number'],
    ['maxBets', 'Max bets (0 = no limit)', 'number'],
    ['maxSpeed', 'Max speed, bets/s (0 = no limit)', 'number'],
    ['parallel', 'Bets at once (1 = wait)', 'number'],
    ['maxErrors', 'Stop after errors in a row (0 = never)', 'number'],
  ];
  const INPUTS = FIELDS.filter((f) => f[2] !== 'info');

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
    .dab-row .dab-info{width:120px;text-align:right;color:#fff;font-weight:600}
    #dab-btn{width:100%;margin:8px 0;padding:8px;border:0;border-radius:6px;font-weight:700;
      cursor:pointer;background:#1fff20;color:#05080a}
    #dab-btn.stop{background:#ed4163;color:#fff}
    #dab-stats{display:grid;grid-template-columns:1fr 1fr;gap:2px 10px;margin:6px 0}
    #dab-log{background:#0f212e;border-radius:6px;padding:6px;height:140px;overflow:auto;
      font:11px/1.35 ui-monospace,monospace}
    #dab-log .win{color:#1fff20} #dab-log .loss{color:#ed4163}
    #dab-log .err{color:#ff9f43} #dab-log .warn{color:#feca57} #dab-log .info{color:#54a0ff}
    .dab-mode{font-size:10px;padding:1px 6px;border-radius:8px;margin-left:6px;background:#54a0ff;color:#05080a}
    .dab-mode.real{background:#ed4163;color:#fff}
  `);

  const panel = document.createElement('div');
  panel.id = 'dab-panel';
  panel.innerHTML = `
    <div id="dab-head"><span>🎲 Originals Elevated<span id="dab-modetag" class="dab-mode"></span></span>
      <span id="dab-toggle">–</span></div>
    <div class="dab-body">
      ${FIELDS.map(([key, label, type, opts, showIn]) => `
        <div class="dab-row" data-show="${showIn || ''}"><label for="dab-${key}">${label}</label>
          ${type === 'select'
            ? `<select id="dab-${key}">${opts.map((o) => `<option value="${o}">${o}</option>`).join('')}</select>`
            : type === 'info'
              ? `<span id="dab-${key}" class="dab-info"></span>`
              : `<input id="dab-${key}" type="${type}" step="any" autocomplete="off">`}
        </div>`).join('')}
      <button id="dab-btn">START</button>
      <div id="dab-stats"></div>
      <div id="dab-log"></div>
    </div>`;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#dab-' + id);

  function writeForm() {
    for (const [key] of INPUTS) $(key).value = cfg[key];
    updateMultiplier();
    updateVisibility();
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

  function updateVisibility() {
    const mode = $('mode').value === 'simulation' ? 'sim' : 'real';
    panel.querySelectorAll('.dab-row[data-show]').forEach((row) => {
      const show = row.dataset.show;
      row.style.display = !show || show === mode ? '' : 'none';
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
    const cur = sim ? 'SIM' : (cfg.currency || '').toUpperCase();
    const secs = state.startedAt ? (performance.now() - state.startedAt) / 1000 : 0;
    const speed = secs > 0 ? (state.bets / secs).toFixed(1) : '0';
    const ping = state.rttCount ? Math.round(state.rttSum / state.rttCount) + ' ms' : '–';

    if (sim && state.startedAt) $('simBalance').value = state.simBalance;

    $('stats').innerHTML = `
      <span>Bets: ${state.bets}</span><span>Streak: ${state.streak}</span>
      <span>Wins: ${state.wins}</span><span>Losses: ${state.losses}</span>
      <span>Wagered: ${fmt(state.wagered)}</span><span>Next bet: ${fmt(state.bet)}</span>
      <span>Speed: ${speed} bets/s</span><span>Avg reply: ${ping}</span>
      ${sim ? `<span style="grid-column:1/3">Sim balance: ${fmt(state.startedAt ? state.simBalance : cfg.simBalance, 2)}</span>` : ''}
      <span style="grid-column:1/3;color:${state.profit >= 0 ? '#1fff20' : '#ed4163'}">
        Profit: ${state.profit >= 0 ? '+' : ''}${fmt(state.profit)} ${cur}</span>`;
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
  $('target').addEventListener('input', () => syncFrom('target'));
  $('chance').addEventListener('input', () => syncFrom('chance'));
  $('condition').addEventListener('change', () => syncFrom('condition'));
  $('mode').addEventListener('change', () => { updateVisibility(); readForm(); render(); });
  panel.addEventListener('change', () => { if (!state.running) { readForm(); saveCfg(); } });

  // Settings saved by older versions: make target/chance consistent.
  if (!('target' in GM_getValue('cfg', {}))) cfg.target = targetFromChance(cfg.condition, cfg.chance);
  cfg.chance = chanceFromTarget(cfg.condition, cfg.target);

  writeForm();
  render();
  log(`Ready (${isSim() ? 'simulation' : 'real'} mode). Simulation places real 0-value bets.`, 'info');
})();
