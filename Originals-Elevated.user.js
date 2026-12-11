// ==UserScript==
// @name         Originals Elevated
// @namespace    originals-elevated
// @version      0.9.0
// @description  Dice control panel for Stake Originals. Uses your logged-in Stake session.
// @match        https://stake1022.com/*
// @include      /^https:\/\/([^/]*\.)?stake\d*\.[a-z.]+\/.*$/
// @updateURL    https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @downloadURL  https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @connect      api.coingecko.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 1. CONSTANTS
   * ------------------------------------------------------------------ */

  // Stake requests only ever go to the Stake site you are on (same origin).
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
  const RATE_QUERY = `query CurrencyRates { info { currencies { name idr } } }`;
  const BALANCE_QUERY = `query UserBalances { user { id balances { available { amount currency } } } }`;
  const SEED_MUTATION = `mutation RotateSeedPair($seed: String!) { rotateSeedPair(seed: $seed) { __typename } }`;

  const WALLETS = [
    ['idr', 'IDR'], ['usdt', 'USDT'], ['btc', 'BTC'], ['eth', 'ETH'], ['ltc', 'LTC'],
    ['trx', 'TRX'], ['doge', 'DOGE'], ['bnb', 'BNB'], ['sol', 'SOL'], ['xrp', 'XRP'],
  ];
  const COINGECKO_IDS = {
    usdt: 'tether', btc: 'bitcoin', eth: 'ethereum', ltc: 'litecoin', trx: 'tron',
    doge: 'dogecoin', bnb: 'binancecoin', sol: 'solana', xrp: 'ripple',
  };
  const MAX_PARALLEL = 5; // "Max" speed: bets sent without waiting

  // "Acund 1.48x": 3 steps, each a multiple of the current base bet.
  // Win → next step. Win on the last step → back to the original base bet.
  // Lose on any step → base bet doubles, start again at step 1.
  const ACUND_STEPS = [
    { factor: 1,   target: 1.48 },
    { factor: 1.5, target: 1.29 },
    { factor: 2,   target: 1.13 },
  ].map((s) => Object.assign(s, { chance: Math.round((99 / s.target) * 100) / 100 }));

  /* ------------------------------------------------------------------ *
   * 2. SETTINGS, SESSION & STATE
   * ------------------------------------------------------------------ */

  const DEFAULTS = {
    mode: 'simulation',   // 'simulation' (real 0-value bets, fake credit) or 'real'
    currency: 'idr',      // wallet the bets are placed in
    idrRate: 0,           // IDR per 1 coin for crypto wallets; 0 = automatic
    simBalance: 10000000, // simulation credit (IDR)
    strategy: 'custom',   // 'custom', 'acund148' or 'wager'
    baseBet: 0,           // IDR
    condition: 'above',
    target: 50.5,
    chance: 49.5,         // always kept in sync with target
    onWin: 'reset',
    onWinPct: 0,
    onLoss: 'reset',
    onLossPct: 100,
    stopProfit: 0,        // IDR, 0 = off
    stopLoss: 0,          // IDR, required for real-money bets
    maxBet: 0,            // IDR, 0 = off
    maxBets: 0,           // 0 = no limit
    speed: 'normal',      // 'normal' (wait for Stake) or 'max' (5 at once, fixed bet only)
    autoSeed: 0,          // change seed every N rolls (0 = off)
    wagerBet: 2000,       // Acund Wager mode: bet at 99% (IDR)
    wagerLimit: 10000,    // switch to recovery when wager loss goes above this (IDR)
    recoveryBase: 400,    // Acund 1.48x base bet during recovery (IDR)
  };

  const savedCfg = GM_getValue('cfg', {});
  let cfg = Object.assign({}, DEFAULTS, savedCfg);
  if (!cfg.v08) { cfg.currency = 'idr'; cfg.v08 = true; }           // switch to the IDR wallet once
  if (!WALLETS.some((w) => w[0] === cfg.currency)) cfg.currency = 'idr';
  if (!('target' in savedCfg)) cfg.target = cfg.condition === 'above' ? 100 - cfg.chance : cfg.chance;
  const saveCfg = () => GM_setValue('cfg', cfg);

  // Session = what the graph, records and stats show. Keeps adding until Reset.
  const NEW_SESSION = () => ({
    bets: 0, wins: 0, losses: 0, wagered: 0, profit: 0, pts: [[0, 0]],
    streak: 0, maxWin: 0, maxLose: 0, peak: 0, trough: 0,
  });
  const savedSess = GM_getValue('sess', {});
  let sess = Object.assign(NEW_SESSION(), savedSess);
  if (!('peak' in savedSess)) { // older versions: work the records out from the graph
    for (const p of sess.pts) { sess.peak = Math.max(sess.peak, p[1]); sess.trough = Math.min(sess.trough, p[1]); }
  }
  let sessDirty = 0;
  const saveSess = () => { GM_setValue('sess', sess); sessDirty = 0; };

  const state = {
    running: false, active: 0, inflight: 0, doneResolve: null,
    bets: 0, profit: 0, errors: 0, streak: 0,
    customBet: 0, acund: { step: 0, base: 0 },
    wager: { recovering: false, loss: 0, acund: { step: 0, base: 0 } }, // Acund Wager mode
    rollsSinceSeed: 0, seedAuto: false,
    simBalance: 0, startedAt: 0, rttSum: 0, rttCount: 0,
    rate: 0, rateSource: '',         // IDR per coin (crypto wallets)
    balance: null, balanceErr: false, // real wallet balance, in the wallet's currency
    seedPending: false, seedBusy: false,
    maxNoteShown: false,
  };

  const isSim = () => cfg.mode === 'simulation';
  const isAcund = () => cfg.strategy === 'acund148';
  const isWager = () => cfg.strategy === 'wager';
  const WAGER_CHANCE = 99; // x1.00: a win returns the bet, a loss costs it
  const isIdr = () => cfg.currency === 'idr';
  const walletName = () => cfg.currency.toUpperCase();

  /* ------------------------------------------------------------------ *
   * 3. HELPERS
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round8 = (n) => Math.round(n * 1e8) / 1e8;
  const round4 = (n) => Math.round(n * 1e4) / 1e4;
  const round2 = (n) => Math.round(n * 100) / 100;

  // Indonesian number style: 2.487.350 and 1.234,5
  const num = (n, d = 2) => Number(n).toLocaleString('id-ID', { maximumFractionDigits: d });
  const idr = (n) => (n < 0 ? '-' : '') + 'Rp ' + num(Math.abs(n));
  const signed = (s, n) => (n > 0 ? '+' : '') + s;
  const xMult = (m) => 'x' + Number(m).toFixed(2);
  const clock = () => new Date().toLocaleTimeString('en-GB');

  const randomSeed = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  const rid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  // above: win if result > target → chance = 100 - target
  // below: win if result < target → chance = target
  const chanceFromTarget = (cond, t) => round4(cond === 'above' ? 100 - t : t);
  const targetFromChance = (cond, c) => round4(cond === 'above' ? 100 - c : c);
  const multiplierFor = (chance) => Math.floor((99 / chance) * 1e4) / 1e4; // 1% house edge

  // IDR → amount in the wallet's currency
  const rateNow = () => (cfg.idrRate > 0 ? cfg.idrRate : state.rate);
  function toWallet(idrAmount, rate = rateNow()) {
    if (isIdr()) return round2(idrAmount);
    return rate > 0 ? round8(idrAmount / rate) : 0;
  }

  // Your logged-in Stake session (a token saved by an older version is still used if present).
  function getToken() {
    if (savedCfg.token && savedCfg.token.trim()) return savedCfg.token.trim();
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
    const res = await fetch(API, { method: 'POST', credentials: 'include', headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || (json.errors && json.errors.length)) throw new Error(errorText(json, res));
    return json.data;
  }

  function gmGetJson(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 10000,
        onload: (r) => { try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('bad response')); } },
        onerror: () => reject(new Error('network error')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }

  /* ------------------------------------------------------------------ *
   * 4. STAKE: RATE, BALANCE, SEED, DICE
   * ------------------------------------------------------------------ */

  // Crypto wallets only: IDR price of 1 coin. Stake first, CoinGecko as backup.
  async function refreshRate() {
    if (isIdr()) { updateConversions(); return; }
    const coin = cfg.currency;
    try {
      const data = await gql({ query: RATE_QUERY });
      const c = data && data.info && data.info.currencies && data.info.currencies.find((x) => x.name === coin);
      if (!c || !(c.idr > 0)) throw new Error('no rate');
      state.rate = c.idr; state.rateSource = 'Stake';
    } catch (e) {
      try {
        const id = COINGECKO_IDS[coin];
        const j = await gmGetJson(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=idr`);
        const r = j && j[id] && j[id].idr;
        if (!(r > 0)) throw new Error('no rate');
        state.rate = r; state.rateSource = 'CoinGecko';
      } catch (e2) {
        if (!(cfg.idrRate > 0)) log(`Couldn't load the ${walletName()} rate. Enter it in "IDR per 1 coin".`, 'err');
      }
    }
    updateConversions();
  }

  async function refreshBalance() {
    try {
      const data = await gql({ query: BALANCE_QUERY });
      const list = (data && data.user && data.user.balances) || [];
      const b = list.find((x) => x.available && x.available.currency === cfg.currency);
      state.balance = b ? Number(b.available.amount) : 0;
      state.balanceErr = false;
    } catch (e) {
      if (!state.balanceErr) log('Balance: ' + e.message, 'err');
      state.balanceErr = true;
    }
    updateBalanceBox();
  }

  async function changeSeed() {
    state.seedBusy = true;
    renderSeedButton();
    try {
      await gql({ query: SEED_MUTATION, variables: { seed: randomSeed() } });
      log(state.seedAuto ? 'Seed changed (auto)' : 'Seed changed', 'info');
      state.rollsSinceSeed = 0;
    } catch (e) {
      log('Seed change failed: ' + e.message, 'err');
    }
    state.seedBusy = false;
    state.seedPending = false;
    state.seedAuto = false;
    renderSeedButton();
  }

  async function diceRoll(walletAmount, bet) {
    const data = await gql({
      query: DICE_MUTATION,
      variables: {
        amount: walletAmount, target: bet.target, condition: cfg.condition,
        currency: cfg.currency, identifier: rid(),
      },
    });
    const d = data && data.diceRoll;
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    return d;
  }

  // One bet. Amounts are IDR. Simulation places a REAL 0-value bet (real result)
  // and applies your simulated IDR amount to the simulation balance.
  async function placeBet(bet) {
    const wallet = isSim() ? 0 : toWallet(bet.amount, state.rateRun);
    if (!isSim() && bet.amount > 0 && wallet <= 0) throw new Error('Bet too small after conversion');

    const d = await diceRoll(wallet, bet);
    const result = d.state && d.state.result;
    const won = result != null
      ? (cfg.condition === 'above' ? result > bet.target : result < bet.target)
      : d.payoutMultiplier > 0;
    const mult = won ? (d.payoutMultiplier > 0 ? d.payoutMultiplier : bet.mult) : 0;
    return { amount: bet.amount, wallet, payout: round2(bet.amount * mult), mult, won };
  }

  /* ------------------------------------------------------------------ *
   * 5. STRATEGIES
   * ------------------------------------------------------------------ */

  function makeBet(amount, chance, target) {
    if (target == null) target = round2(targetFromChance(cfg.condition, chance));
    return { amount: round2(amount), chance, target, mult: multiplierFor(chance) };
  }

  function acundBet(a) {
    const st = ACUND_STEPS[a.step];
    return Object.assign(makeBet(a.base * st.factor, st.chance), { step: a.step + 1, base: a.base });
  }

  // Acund 1.48x rules. Win → next step; win on the last step → back to `resetBase`.
  // Lose on any step → base doubles, start again at step 1.
  function acundAdvance(a, won, resetBase) {
    if (won) {
      a.step++;
      if (a.step >= ACUND_STEPS.length) { a.step = 0; a.base = resetBase; }
    } else {
      a.base = round2(a.base * 2);
      a.step = 0;
    }
  }

  function planNext() {
    if (isWager()) {
      const w = state.wager;
      if (w.recovering) return Object.assign(acundBet(w.acund), { phase: 'recovery' });
      return Object.assign(makeBet(cfg.wagerBet, WAGER_CHANCE), { phase: 'wager' });
    }
    if (isAcund()) return acundBet(state.acund);
    return makeBet(state.customBet, cfg.chance, cfg.target);
  }

  function afterResult(r, bet) {
    if (isWager()) {
      const w = state.wager;
      const net = round2(r.payout - r.amount);
      if (bet.phase === 'wager') {
        w.loss = round2(Math.max(0, w.loss - net));
        if (!w.recovering && w.loss > cfg.wagerLimit) {
          w.recovering = true;
          w.acund = { step: 0, base: cfg.recoveryBase };
          log(`Entering recovery mode (lost ${idr(w.loss)})`, 'warn');
        }
      } else if (bet.phase === 'recovery') {
        w.loss = round2(w.loss - net);
        acundAdvance(w.acund, r.won, cfg.recoveryBase);
        if (w.recovering && w.loss <= 0) {
          w.recovering = false;
          w.loss = 0;
          log('Recovered, back to wager mode', 'info');
          ensureWorkers(); // back to Max speed
        }
      }
      return;
    }
    if (isAcund()) { acundAdvance(state.acund, r.won, cfg.baseBet); return; }
    if (workerCount() > 1) return; // fixed bet at Max speed
    const mode = r.won ? cfg.onWin : cfg.onLoss;
    const pct = r.won ? cfg.onWinPct : cfg.onLossPct;
    state.customBet = mode === 'increase' ? round2(state.customBet * (1 + pct / 100)) : cfg.baseBet;
  }

  function restartProgression() {
    state.customBet = cfg.baseBet;
    state.acund = { step: 0, base: cfg.baseBet };
    state.wager = { recovering: false, loss: 0, acund: { step: 0, base: cfg.recoveryBase } };
  }

  // Max speed needs a fixed bet; everything else waits for each result.
  const canMax = () => !isAcund() && !isWager() && cfg.onWin === 'reset' && cfg.onLoss === 'reset';
  function workerCount() {
    if (isWager()) return state.wager.recovering ? 1 : MAX_PARALLEL; // wager: always Max, recovery: Normal
    return cfg.speed === 'max' && canMax() ? MAX_PARALLEL : 1;
  }

  /* ------------------------------------------------------------------ *
   * 6. MAIN LOOP
   * ------------------------------------------------------------------ */

  function validate() {
    if (cfg.baseBet < 0) return 'Base bet cannot be negative';
    if (isWager()) {
      if (cfg.wagerBet < 0 || cfg.recoveryBase < 0) return 'Bets cannot be negative';
      if (!(cfg.wagerLimit > 0)) return 'Set "Recovery after loss above"';
      if (isSim()) {
        if (!state.running && cfg.wagerBet > cfg.simBalance) return 'Wager bet is bigger than simulation balance';
      } else if ((cfg.wagerBet > 0 || cfg.recoveryBase > 0) && !(cfg.stopLoss > 0)) {
        return 'Set a stop-loss before betting real money';
      }
      return '';
    }
    if (!isAcund() && !(cfg.chance >= 0.0001 && cfg.chance <= 100))
      return 'Win chance must be 0.0001–100% (check target)';
    if (isSim()) {
      if (!state.running && cfg.baseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
    } else if (cfg.baseBet > 0 && !(cfg.stopLoss > 0)) {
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

  function record(r) {
    const net = round2(r.payout - r.amount);
    state.bets++;
    state.profit = round2(state.profit + net);
    state.streak = r.won ? (state.streak > 0 ? state.streak + 1 : 1) : (state.streak < 0 ? state.streak - 1 : -1);

    sess.bets++;
    sess.wagered = round2(sess.wagered + r.amount);
    sess.profit = round2(sess.profit + net);
    if (r.won) { sess.wins++; sess.streak = sess.streak > 0 ? sess.streak + 1 : 1; }
    else       { sess.losses++; sess.streak = sess.streak < 0 ? sess.streak - 1 : -1; }
    sess.maxWin = Math.max(sess.maxWin, sess.streak);
    sess.maxLose = Math.max(sess.maxLose, -sess.streak);
    sess.peak = Math.max(sess.peak, sess.profit);
    sess.trough = Math.min(sess.trough, sess.profit);
    sess.pts.push([sess.bets, sess.profit]);
    if (sess.pts.length > 4000) sess.pts = sess.pts.filter((pt, i, a) => i % 2 === 0 || i === a.length - 1);
    if (++sessDirty >= 25) saveSess();

    logBet(r, net);
  }

  function ensureWorkers() {
    while (state.running && state.active < workerCount()) worker();
  }

  // One worker = one bet at a time. Max speed runs several workers together.
  async function worker() {
    state.active++;
    try {
      while (state.running) {
        if (state.active > workerCount()) break; // speed lowered: extra workers leave
        if (cfg.maxBets > 0 && state.bets + state.inflight >= cfg.maxBets) { stop('max number of bets reached'); break; }

        // Change seed between bets, once nothing is in flight.
        if (state.seedPending) {
          if (state.seedBusy || state.inflight > 0) { await sleep(20); continue; }
          await changeSeed();
          continue;
        }

        const bet = planNext();
        const walletAmt = isSim() ? 0 : toWallet(bet.amount, state.rateRun);

        // Safety checks BEFORE placing the bet. Bets still in flight count as if they all lose.
        if (cfg.maxBet > 0 && bet.amount > cfg.maxBet) { stop('next bet ' + idr(bet.amount) + ' is above max bet'); break; }
        if (cfg.stopLoss > 0 && state.profit - (state.inflight + 1) * bet.amount < -cfg.stopLoss) {
          if (state.inflight === 0) { stop('next bet ' + idr(bet.amount) + ' could pass stop-loss'); break; }
          await sleep(20); continue;
        }
        if (isSim()) {
          if (bet.amount > state.simBalance) { stop('not enough simulation balance'); break; }
          state.simBalance = round2(state.simBalance - bet.amount); // reserve while in flight
        } else if (state.balance != null && walletAmt * (state.inflight + 1) > state.balance + 1e-9) {
          if (state.inflight === 0) { stop('not enough balance'); break; }
          await sleep(20); continue;
        }

        let r = null, errMsg = '';
        state.inflight++;
        try {
          const t0 = performance.now();
          r = await placeBet(bet);
          state.rttSum += performance.now() - t0;
          state.rttCount++;
          state.errors = 0;
        } catch (e) {
          errMsg = e.message || String(e);
        }
        state.inflight--;

        if (!r) {
          if (isSim()) state.simBalance = round2(state.simBalance + bet.amount); // give the reserve back
          if (!isSim() && /insufficient|not enough|balance/i.test(errMsg)) {
            log('Error: ' + errMsg, 'err');
            stop('not enough balance');
            break;
          }
          state.errors++;
          log('Error: ' + errMsg, 'err');
          await sleep(2000); // errors never stop the run; wait and try again
          continue;
        }

        if (isSim()) state.simBalance = round2(state.simBalance + r.payout);
        else if (state.balance != null) state.balance = round8(state.balance + r.wallet * (r.mult - 1));

        record(r); // always recorded, even if STOP was pressed meanwhile — the bet happened
        afterResult(r, bet);
        state.rollsSinceSeed++;
        if (cfg.autoSeed > 0 && state.rollsSinceSeed >= cfg.autoSeed && !state.seedPending && !state.seedBusy) {
          state.seedPending = true; state.seedAuto = true;
        }
        render();

        if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) { stop('profit target reached'); break; }
      }
    } finally {
      state.active--;
      if (state.active === 0 && state.doneResolve) { const done = state.doneResolve; state.doneResolve = null; done(); }
    }
  }

  async function run() {
    if (state.active > 0) return log('Wait for pending bets to finish', 'warn');
    readForm();
    saveCfg();
    const problem = validate();
    if (problem) return log(problem, 'err');

    if (!isIdr()) {
      if (!(cfg.idrRate > 0)) await refreshRate();
      state.rateRun = rateNow();
      if (!isSim() && !(state.rateRun > 0)) return log(`No ${walletName()} rate: enter "IDR per 1 coin"`, 'err');
    }
    if (!isSim()) await refreshBalance();
    if (!isAcund() && (cfg.chance < 0.01 || cfg.chance > 98))
      log('Note: Stake dice may reject chances outside about 0.01–98%', 'warn');
    if (!isWager() && cfg.speed === 'max' && !canMax()) log('Max speed needs a fixed bet: running at Normal', 'warn');

    Object.assign(state, {
      running: true, inflight: 0, bets: 0, profit: 0, errors: 0, streak: 0,
      simBalance: cfg.simBalance, startedAt: performance.now(), rttSum: 0, rttCount: 0,
      rollsSinceSeed: 0,
    });
    restartProgression();

    const what = isWager() ? `Acund Wager mode (${idr(cfg.wagerBet)} at 99%)`
      : isAcund() ? 'Acund 1.48x'
      : `${cfg.condition} ${num(cfg.target, 4)} (${num(cfg.chance, 4)}%, ${xMult(multiplierFor(cfg.chance))})`;
    log(`Started (${isSim() ? 'simulation' : 'REAL'}): ${what}`, 'info');
    render();

    const done = new Promise((resolve) => { state.doneResolve = resolve; });
    ensureWorkers();
    await done;

    stop(); // in case every worker left on its own
    if (isSim()) { cfg.simBalance = state.simBalance; saveCfg(); }
    saveSess();
    if (!isSim()) refreshBalance();
    writeForm();
    render();
  }

  /* ------------------------------------------------------------------ *
   * 7. UI PANEL
   * ------------------------------------------------------------------ */

  // [key, label, type, options, show]  show: { mode: 'sim'|'real', strat: 'custom'|'acund', wallet: 'crypto' }
  const FIELDS = [
    ['mode', 'Mode', 'select', ['simulation', 'real']],
    ['simBalance', 'Set sim balance (IDR)', 'number', null, { mode: 'sim' }],
    ['currency', 'Wallet', 'select', WALLETS],
    ['idrRate', 'IDR per 1 coin (0 = auto)', 'number', null, { wallet: 'crypto' }],
    ['rateInfo', 'Rate', 'info', null, { wallet: 'crypto' }],
    ['strategy', 'Strategy', 'select', [['custom', 'Custom'], ['acund148', 'Acund 1.48x'], ['wager', 'Acund Wager mode']]],
    ['baseBet', 'Base bet (IDR)', 'number', null, { strat: 'custom acund' }],
    ['wagerBet', 'Wager bet (IDR)', 'number', null, { strat: 'wager' }],
    ['wagerLimit', 'Recovery after loss above (IDR)', 'number', null, { strat: 'wager' }],
    ['recoveryBase', 'Recovery base bet (IDR)', 'number', null, { strat: 'wager' }],
    ['baseCoin', '↳ converted', 'info', null, { wallet: 'crypto' }],
    ['condition', 'Roll', 'select', ['above', 'below']],
    ['target', 'Target number', 'number', null, { strat: 'custom' }],
    ['chance', 'Win chance %', 'number', null, { strat: 'custom' }],
    ['multiplier', 'Payout', 'info', null, { strat: 'custom' }],
    ['onWin', 'On win', 'select', ['reset', 'increase'], { strat: 'custom' }],
    ['onWinPct', '↳ increase by %', 'number', null, { strat: 'custom' }],
    ['onLoss', 'On loss', 'select', ['reset', 'increase'], { strat: 'custom' }],
    ['onLossPct', '↳ increase by %', 'number', null, { strat: 'custom' }],
    ['stopProfit', 'Stop at profit (IDR, 0 = off)', 'number'],
    ['stopLoss', 'Stop-loss (IDR)', 'number'],
    ['maxBet', 'Max single bet (IDR, 0 = off)', 'number'],
    ['maxBets', 'Max roll number (0 = no limit)', 'number'],
    ['speed', 'Speed', 'select', [['normal', 'Normal'], ['max', 'Max (5 at once)']], { strat: 'custom' }],
    ['autoSeed', 'Auto change seed every (rolls, 0 = off)', 'number'],
  ];
  const INPUTS = FIELDS.filter((f) => f[2] !== 'info');
  const LOCKED_WHILE_RUNNING = ['mode', 'currency', 'simBalance']; // everything else can change live

  GM_addStyle(`
    #dab-panel{position:fixed;right:10px;bottom:10px;z-index:2147483647;width:min(320px,92vw);
      max-height:85vh;overflow:auto;background:#1a2c38;color:#d5dceb;border:1px solid #2f4553;
      border-radius:10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px #0008}
    #dab-panel.min .dab-body{display:none}
    #dab-head{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;
      background:#213743;border-radius:10px 10px 0 0;cursor:grab;font-weight:600;
      touch-action:none;user-select:none;-webkit-user-select:none}
    #dab-head.dragging{cursor:grabbing}
    .dab-body{padding:8px 10px}
    #dab-balbox{background:#0f212e;border-radius:6px;padding:8px 10px;margin-bottom:8px}
    #dab-balrow{display:flex;justify-content:space-between;align-items:baseline;gap:6px}
    #dab-balrow span:first-child{color:#b1bad3}
    #dab-bal{font-size:16px;font-weight:700;color:#fff;text-align:right}
    #dab-simbal{text-align:right;font-size:11px;color:#54a0ff;margin-top:2px}
    .dab-row{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
    .dab-row label{flex:1;color:#b1bad3}
    .dab-row input,.dab-row select{width:130px;background:#0f212e;color:#fff;border:1px solid #2f4553;
      border-radius:4px;padding:3px 5px;font-size:12px}
    .dab-row input:disabled,.dab-row select:disabled{opacity:.55}
    .dab-row .dab-info{max-width:180px;text-align:right;color:#fff;font-weight:600}
    #dab-btns{display:grid;grid-template-columns:2fr 1fr;gap:6px;margin:8px 0}
    #dab-btn{padding:8px;border:0;border-radius:6px;font-weight:700;cursor:pointer;background:#1fff20;color:#05080a}
    #dab-btn.stop{background:#ed4163;color:#fff}
    #dab-seed{padding:8px 4px;border:0;border-radius:6px;cursor:pointer;background:#2f4553;color:#fff;font-size:12px}
    #dab-seed:disabled{opacity:.6;cursor:default}
    #dab-graphhead{display:flex;justify-content:space-between;align-items:center;margin:2px 0}
    #dab-graphhead span{color:#b1bad3}
    #dab-reset{height:22px;padding:0 8px;font-size:11px;color:#b1bad3;border:1px solid #2f4553;
      background:#0f212e;border-radius:4px;cursor:pointer}
    #dab-sessprofit{font-size:18px;font-weight:700;margin-bottom:6px}
    #dab-graphbox{position:relative;height:140px;background:#0f212e;border-radius:6px}
    #dab-graph{width:100%;height:100%;display:block;touch-action:none}
    #dab-tip{position:absolute;top:6px;left:6px;display:none;background:#213743;border:1px solid #2f4553;
      border-radius:4px;padding:2px 6px;font-size:11px;pointer-events:none;white-space:nowrap}
    #dab-records{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:8px}
    .dab-tile{background:#0f212e;border-radius:6px;padding:5px 8px}
    .dab-tile div:first-child{color:#b1bad3;font-size:11px}
    .dab-tile div:last-child{font-weight:700;font-size:13px}
    #dab-stats{display:grid;grid-template-columns:1fr 1fr;gap:2px 10px;margin:8px 0 6px}
    #dab-stats .full{grid-column:1/3}
    #dab-logbox{background:#0f212e;border-radius:6px;padding:2px 6px;height:170px;overflow:auto;
      font:11px/1.35 ui-monospace,monospace}
    #dab-logbox table{width:100%;border-collapse:collapse;table-layout:fixed;font:inherit;color:inherit}
    #dab-logbox th,#dab-logbox td{font:inherit}
    #dab-logbox th{position:sticky;top:0;background:#0f212e;color:#7a8ea0;font-weight:400;text-align:right;padding:3px 0}
    #dab-logbox th:first-child,#dab-logbox td:first-child{text-align:left;color:#b1bad3;width:27%}
    #dab-logbox td{text-align:right;padding:2px 0;border-top:1px solid #1a2c38;overflow:hidden;text-overflow:ellipsis}
    #dab-logbox .win{color:#1fff20} #dab-logbox .loss{color:#ed4163}
    #dab-logbox .err{color:#ff9f43} #dab-logbox .warn{color:#feca57} #dab-logbox .info{color:#54a0ff}
    #dab-logbox td.msg{white-space:normal;text-align:right}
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
    <div id="dab-head" title="Drag to move, tap to collapse">
      <span><span style="color:#7a8ea0;margin-right:4px">⠿</span>Originals Elevated<span id="dab-modetag" class="dab-mode"></span></span>
      <span id="dab-toggle">–</span></div>
    <div class="dab-body">
      <div id="dab-balbox"><div id="dab-balrow"><span>Balance</span><span id="dab-bal">…</span></div>
        <div id="dab-simbal"></div></div>
      ${FIELDS.map(([key, label, type, opts, show]) => `
        <div class="dab-row" data-mode="${(show && show.mode) || ''}" data-strat="${(show && show.strat) || ''}"
             data-wallet="${(show && show.wallet) || ''}">
          <label for="dab-${key}">${label}</label>
          ${type === 'select'
            ? `<select id="dab-${key}">${opts.map(optionHtml).join('')}</select>`
            : type === 'info'
              ? `<span id="dab-${key}" class="dab-info"></span>`
              : `<input id="dab-${key}" type="${type}" step="any" autocomplete="off">`}
        </div>`).join('')}
      <div id="dab-btns"><button id="dab-btn">START</button><button id="dab-seed">↻ Change seed</button></div>
      <div id="dab-graphhead"><span>Profit (since reset)</span><button id="dab-reset" title="Clear graph, records and stats">↻ Reset</button></div>
      <div id="dab-sessprofit">Rp 0</div>
      <div id="dab-graphbox"><canvas id="dab-graph"></canvas><div id="dab-tip"></div></div>
      <div id="dab-records"></div>
      <div id="dab-stats"></div>
      <div id="dab-logbox"><table>
        <thead><tr><th>Time</th><th>Bet</th><th>Payout</th><th>Profit</th></tr></thead>
        <tbody id="dab-log"></tbody></table></div>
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
    cfg.target = round4(cfg.target); // target is the source of truth; chance follows it
    cfg.chance = chanceFromTarget(cfg.condition, cfg.target);
  }

  function syncFrom(key) {
    const cond = $('condition').value;
    if (key === 'target') {
      const t = parseFloat($('target').value);
      if (isFinite(t)) $('chance').value = chanceFromTarget(cond, t);
    } else {
      const c = parseFloat($('chance').value);
      if (isFinite(c)) $('target').value = targetFromChance(cond, c);
    }
    updateMultiplier();
  }

  function updateMultiplier() {
    const c = parseFloat($('chance').value);
    $('multiplier').textContent = c > 0 && c <= 100 ? xMult(multiplierFor(c)) : '–';
  }

  function updateConversions() {
    if (isIdr()) return;
    const coin = walletName();
    const manual = parseFloat($('idrRate').value) || 0;
    const rate = manual > 0 ? manual : state.rate;
    $('rateInfo').textContent = manual > 0 ? 'using your rate'
      : state.rate > 0 ? `1 ${coin} = ${idr(state.rate)} (${state.rateSource})` : 'loading…';
    const base = parseFloat($($('strategy').value === 'wager' ? 'wagerBet' : 'baseBet').value) || 0;
    $('baseCoin').textContent = rate > 0 ? `≈ ${num(round8(base / rate), 8)} ${coin}` : '–';
    updateBalanceBox();
  }

  function updateBalanceBox() {
    let txt = '…';
    if (state.balance != null) {
      if (isIdr()) txt = idr(state.balance);
      else {
        const rate = rateNow();
        txt = `${num(state.balance, 8)} ${walletName()}` + (rate > 0 ? ` ≈ ${idr(state.balance * rate)}` : '');
      }
    } else if (state.balanceErr) txt = '–';
    $('bal').textContent = txt;
    const simBal = state.running ? state.simBalance : cfg.simBalance;
    $('simbal').textContent = isSim() ? 'Sim: ' + idr(simBal) : '';
    $('simbal').style.display = isSim() ? '' : 'none';
  }

  function updateVisibility() {
    const mode = $('mode').value === 'simulation' ? 'sim' : 'real';
    const sv = $('strategy').value;
    const strat = sv === 'acund148' ? 'acund' : sv === 'wager' ? 'wager' : 'custom';
    const wallet = $('currency').value === 'idr' ? 'idr' : 'crypto';
    panel.querySelectorAll('.dab-row').forEach((row) => {
      const m = row.dataset.mode, s = row.dataset.strat, w = row.dataset.wallet;
      row.style.display = (!m || m === mode) && (!s || s.split(' ').includes(strat)) && (!w || w === wallet) ? '' : 'none';
    });
    const tag = $('modetag');
    tag.textContent = mode === 'sim' ? 'SIM' : 'REAL';
    tag.classList.toggle('real', mode === 'real');
  }

  function renderSeedButton() {
    const b = $('seed');
    const waiting = state.seedPending || state.seedBusy;
    b.disabled = waiting;
    b.textContent = waiting ? 'Changing…' : '↻ Change seed';
  }

  function render() {
    const btn = $('btn');
    btn.textContent = state.running ? 'STOP' : 'START';
    btn.classList.toggle('stop', state.running);
    for (const [key] of INPUTS) $(key).disabled = state.running && LOCKED_WHILE_RUNNING.includes(key);

    const secs = state.startedAt ? (performance.now() - state.startedAt) / 1000 : 0;
    const speed = secs > 0 ? num(state.bets / secs, 1) : '0';
    const ping = state.rttCount ? num(Math.round(state.rttSum / state.rttCount), 0) + ' ms' : '–';

    let next = '–';
    if (state.startedAt) {
      const b = planNext();
      next = `${idr(b.amount)} @${xMult(b.mult)}` + (b.step ? ` (step ${b.step}, base ${idr(b.base)})` : '');
    }
    let status = '';
    if (isWager()) {
      const w = state.wager;
      status = w.recovering
        ? `<span class="full" style="color:#feca57">Status: Recovery, ${idr(Math.max(0, w.loss))} left to recover</span>`
        : `<span class="full" style="color:#54a0ff">Status: Wager (loss ${idr(w.loss)} / ${idr(cfg.wagerLimit)})</span>`;
    }

    const sp = $('sessprofit');
    sp.textContent = signed(idr(sess.profit), sess.profit);
    sp.style.color = sess.profit >= 0 ? '#1fff20' : '#ed4163';

    $('records').innerHTML = `
      <div class="dab-tile"><div>Longest win streak</div><div style="color:#1fff20">${num(sess.maxWin, 0)}</div></div>
      <div class="dab-tile"><div>Longest lose streak</div><div style="color:#ed4163">${num(sess.maxLose, 0)}</div></div>
      <div class="dab-tile"><div>Highest profit</div><div style="color:#1fff20">${signed(idr(sess.peak), sess.peak)}</div></div>
      <div class="dab-tile"><div>Lowest loss</div><div style="color:#ed4163">${idr(sess.trough)}</div></div>`;

    $('stats').innerHTML = `
      <span>Bets: ${num(sess.bets, 0)}</span><span>Streak: ${state.streak}</span>
      <span style="color:#1fff20">Wins: ${num(sess.wins, 0)}</span><span style="color:#ed4163">Losses: ${num(sess.losses, 0)}</span>
      <span>Speed: ${speed} bets/s</span><span>Avg reply: ${ping}</span>
      <span class="full">Wagered: ${idr(sess.wagered)}</span>
      <span class="full">This run: ${signed(idr(state.profit), state.profit)} in ${num(state.bets, 0)} bets</span>
      ${status}
      <span class="full">Next: ${next}</span>`;

    updateBalanceBox();
    renderSeedButton();
    drawGraphSoon();
  }

  /* ---------- bet log (newest on top, last 50 rows) ---------- */

  function addRow(tr) {
    const body = $('log');
    body.prepend(tr);
    while (body.childElementCount > 50) body.lastChild.remove();
  }

  function logBet(r, net) {
    const cls = r.won ? 'win' : 'loss';
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${clock()}</td><td>${num(r.amount)}</td><td class="${cls}">${xMult(r.mult)}</td>` +
      `<td class="${cls}">${signed(num(net), net)}</td>`;
    addRow(tr);
  }

  function log(msg, cls = 'info') {
    const tr = document.createElement('tr');
    const td1 = document.createElement('td');
    td1.textContent = clock();
    const td2 = document.createElement('td');
    td2.colSpan = 3;
    td2.className = 'msg ' + cls;
    td2.textContent = msg;
    tr.append(td1, td2);
    addRow(tr);
  }

  /* ---------- PnL graph (green above 0, red below) ---------- */

  let graphHover = null, lastGraphDraw = 0, graphTimer = null;

  function drawGraphSoon() {
    const now = performance.now();
    if (now - lastGraphDraw > 100) { lastGraphDraw = now; drawGraph(); return; }
    if (!graphTimer) graphTimer = setTimeout(() => { graphTimer = null; lastGraphDraw = performance.now(); drawGraph(); }, 120);
  }

  function drawGraph() {
    const cv = $('graph');
    const W = cv.clientWidth, H = cv.clientHeight;
    if (!W || !H) return;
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

    const line = () => { x.beginPath(); pts.forEach((p, i) => (i ? x.lineTo(X(p[0]), Y(p[1])) : x.moveTo(X(p[0]), Y(p[1])))); };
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
      tip.textContent = `Bet #${num(p[0], 0)}  ${signed(idr(p[1]), p[1])}`;
      tip.style.color = p[1] >= 0 ? '#1fff20' : '#ed4163';
    } else {
      tip.style.display = 'none';
    }
  }

  function graphPointer(e) {
    const r = $('graph').getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left - 8) / (r.width - 16)));
    const pts = sess.pts, target = frac * (pts[pts.length - 1][0] || 0);
    let lo = 0, hi = pts.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid][0] < target) lo = mid + 1; else hi = mid; }
    if (lo > 0 && Math.abs(pts[lo - 1][0] - target) < Math.abs(pts[lo][0] - target)) lo--;
    graphHover = lo;
    drawGraph();
  }

  /* ---------- events ---------- */

  $('btn').addEventListener('click', () => (state.running ? stop('by user') : run()));

  $('seed').addEventListener('click', () => {
    if (state.seedPending || state.seedBusy) return;
    if (state.running) { state.seedPending = true; renderSeedButton(); } // changed between bets
    else changeSeed();
  });

  $('target').addEventListener('input', () => syncFrom('target'));
  $('chance').addEventListener('input', () => syncFrom('chance'));
  $('condition').addEventListener('change', () => syncFrom('condition'));
  $('baseBet').addEventListener('input', updateConversions);
  $('wagerBet').addEventListener('input', updateConversions);
  $('idrRate').addEventListener('input', updateConversions);

  // Settings apply straight away, also during a run (from the next bet).
  panel.addEventListener('change', (e) => {
    if (!e.target.id || !e.target.id.startsWith('dab-')) return;
    const prev = { strategy: cfg.strategy, baseBet: cfg.baseBet, speed: cfg.speed, currency: cfg.currency,
      onWin: cfg.onWin, onLoss: cfg.onLoss };
    readForm();
    saveCfg();
    updateVisibility();

    if (cfg.currency !== prev.currency) { state.balance = null; refreshRate(); refreshBalance(); }

    if (state.running) {
      const problem = validate();
      if (problem) { stop(problem); return; }
      if (cfg.strategy !== prev.strategy || cfg.baseBet !== prev.baseBet) {
        restartProgression();
        log(isWager() ? 'Changed: starting in wager mode' : `Changed: restart at step 1, base ${idr(cfg.baseBet)}`, 'info');
      }
      if (cfg.speed !== prev.speed || cfg.strategy !== prev.strategy || cfg.onWin !== prev.onWin || cfg.onLoss !== prev.onLoss) {
        if (cfg.speed === 'max' && !canMax()) log('Max speed needs a fixed bet: running at Normal', 'warn');
        ensureWorkers();
      }
    }
    updateConversions();
    render();
  });

  $('reset').addEventListener('click', () => {
    sess = NEW_SESSION();
    saveSess();
    graphHover = null;
    log('Graph, records and stats reset', 'info');
    render();
  });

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

  const cvs = $('graph');
  cvs.addEventListener('pointermove', graphPointer);
  cvs.addEventListener('pointerdown', graphPointer);
  cvs.addEventListener('pointerleave', () => { graphHover = null; drawGraph(); });
  cvs.addEventListener('pointerup', (e) => { if (e.pointerType !== 'mouse') { graphHover = null; drawGraph(); } });

  /* ---------- start up ---------- */

  const savedPos = GM_getValue('pos', null);
  if (savedPos) placePanel(savedPos.left, savedPos.top);

  writeForm();
  render();
  log(`Ready (${isSim() ? 'simulation' : 'real'} mode). Amounts are in IDR.`, 'info');
  refreshBalance();
  refreshRate();
  setInterval(() => { if (!document.hidden) refreshBalance(); }, 5000);
})();
