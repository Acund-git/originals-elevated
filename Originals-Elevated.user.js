// ==UserScript==
// @name         Originals Elevated
// @namespace    originals-elevated
// @version      0.29.0
// @description  Dice, Mines, Limbo and Crash control panel for Stake Originals. Uses your logged-in Stake session.
// @match        https://stake1022.com/*
// @include      /^https:\/\/([^/]*\.)?stake\d*\.[a-z.]+\/.*$/
// @updateURL    https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @downloadURL  https://raw.githubusercontent.com/Acund-git/originals-elevated/main/Originals-Elevated.user.js
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      api.coingecko.com
// @run-at       document-start
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   * 0. EARLY CHAT WATCHER (runs as the page opens, before Stake's own code)
   * Copies every request the page sends to a hand-off list, so the script can
   * learn how Stake sends a chat message. The panel starts once the page is ready.
   * ------------------------------------------------------------------ */
  const PAGE = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
  const EARLY = { frames: [], handler: null, onMsg: null };
  function oeSeen(data, via, sock) {
    if (typeof data !== 'string' || !/^\s*[[{]/.test(data)) return;
    if (EARLY.handler) EARLY.handler(data, via, sock);
    else if (EARLY.frames.length < 300) EARLY.frames.push([data, via, sock]);
  }
  try {
    const of = PAGE.fetch;
    if (of) PAGE.fetch = function (input, init) {
      try {
        if (init && typeof init.body === 'string') oeSeen(init.body, 'http');
        else if (input && typeof input === 'object' && typeof input.clone === 'function' && input.method === 'POST') {
          input.clone().text().then((t) => oeSeen(t, 'http')).catch(() => {});
        }
      } catch (e) { /* ignore */ }
      return of.apply(this, arguments);
    };
    const XP = PAGE.XMLHttpRequest && PAGE.XMLHttpRequest.prototype;
    if (XP) {
      const os = XP.send;
      XP.send = function (body) {
        try { oeSeen(body, 'http'); } catch (e) { /* ignore */ }
        return os.apply(this, arguments);
      };
    }
    const WP = PAGE.WebSocket && PAGE.WebSocket.prototype;
    if (WP) {
      const ws = WP.send;
      WP.send = function (data) {
        try { oeSeen(data, 'ws', this); } catch (e) { /* ignore */ }
        return ws.apply(this, arguments);
      };
    }
    // Incoming live messages (Crash rounds) from every websocket the page opens.
    const OWS = PAGE.WebSocket;
    if (OWS) {
      const Hooked = function (...args) {
        const sock = new OWS(...args);
        try { sock.addEventListener('message', (ev) => { if (EARLY.onMsg) EARLY.onMsg(ev.data, sock); }); } catch (e) { /* ignore */ }
        return sock;
      };
      Hooked.prototype = OWS.prototype;
      for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) Hooked[k] = OWS[k];
      PAGE.WebSocket = Hooked;
    }
  } catch (e) { /* the page can't be watched: chat can't be set up */ }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', main, { once: true });
  else main();

  function main() {

  /* ------------------------------------------------------------------ *
   * 1. CONSTANTS
   * ------------------------------------------------------------------ */

  // Stake requests only ever go to the Stake site you are on (same origin).
  const API = location.origin + '/_api/graphql';
  const VERSION = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '0.29.0';

  const LIMBO_MUTATION = `
    mutation LimboBet($amount: Float!, $multiplierTarget: Float!, $currency: CurrencyEnum!, $identifier: String!) {
      limboBet(amount: $amount, multiplierTarget: $multiplierTarget, currency: $currency, identifier: $identifier) {
        id amount payout payoutMultiplier currency
        state { ... on CasinoGameLimbo { result multiplierTarget } }
      }
    }`;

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
  const MINES_FIELDS = `id active payoutMultiplier amount payout currency
    state { ... on CasinoGameMines { mines minesCount rounds { field payoutMultiplier } } }`;
  const MINES_BET = `mutation MinesBet($amount: Float!, $currency: CurrencyEnum!, $minesCount: Int!, $fields: [Int!]!, $identifier: String!) {
    minesBet(amount: $amount, currency: $currency, minesCount: $minesCount, fields: $fields, identifier: $identifier) { ${MINES_FIELDS} } }`;
  const MINES_NEXT = `mutation MinesNext($fields: [Int!]!) { minesNext(fields: $fields) { ${MINES_FIELDS} } }`;
  const MINES_CASHOUT = `mutation MinesCashout($identifier: String!) { minesCashout(identifier: $identifier) { ${MINES_FIELDS} } }`;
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
  const STRATEGIES = [
    ['custom', 'Custom'], ['acund148', 'Acund 1.48x'], ['wager', 'Acund Wager mode'],
    ['stake', 'Stake Original Strategy'],
  ];
  const MAX_PARALLEL = 5;   // "Max" speed: bets sent without waiting
  const FLIP_AFTER = 5;     // Acund: switch over/under after this many losses in a row
  const WAGER_CHANCE = 99;  // Acund Wager mode: x1.00 — a win returns the bet, a loss costs it
  const TOP_UP = 10000000;  // simulation top up
  const EXPORT_LIMIT = 20000; // bets kept per game for Export CSV (saved across reloads)
  const GAMES = [['dice', 'Dice'], ['mines', 'Mines'], ['limbo', 'Limbo'], ['crash', 'Crash']];
  const GAME_IDS = GAMES.map((g) => g[0]);
  // Stake's smallest bet in every game (IDR). Rp 0 bets are still allowed; anything in between becomes Rp 2.
  const MIN_BET = 2;
  const minBet = (a) => (a > 0 && a < MIN_BET ? MIN_BET : a);
  const gameName = (g) => (GAMES.find((x) => x[0] === g) || [0, g])[1];
  const LIMBO_STRATS = [['custom', 'Custom'], ['acund', 'Acund 1.48x'], ['hunt', 'Payout hunt']];
  const CRASH_STRATS = [['manual', 'Manual'], ['acund', 'Acund 1.48x']];
  // Acund 1.48x for Limbo and Crash: target payout per step, bet = base × factor.
  const X_ACUND = [{ factor: 1, x: 1.48 }, { factor: 1.5, x: 1.29 }, { factor: 2, x: 1.13 }];
  const TILES = 25;
  const PREHEAT = 16; // Mines heatmap: Rp 0 games to fill the heatmap after a fresh start, Reset or seed change

  // "Acund 1.48x": 3 steps, each a multiple of the current base bet.
  const ACUND_STEPS = [
    { factor: 1,   target: 1.48 },
    { factor: 1.5, target: 1.29 },
    { factor: 2,   target: 1.13 },
  ].map((s) => Object.assign(s, { chance: Math.round((99 / s.target) * 100) / 100 }));

  // Stake Original Strategy: "On [trigger] → Do [action]" rules, like Stake's Advanced autobet.
  const TRIGGERS = [
    ['every', 'Every'], ['everyStreak', 'Every streak of'], ['firstStreak', 'First streak of'],
    ['streakGt', 'Streak greater than'], ['streakLt', 'Streak lower than'],
    ['profitGt', 'Profit greater than'], ['profitGte', 'Profit greater or equal'],
    ['profitLt', 'Profit lower than'], ['profitLte', 'Profit lower or equal'],
  ];
  const PROFIT_TRIGGERS = ['profitGt', 'profitGte', 'profitLt', 'profitLte'];
  const BET_TYPES = [['bets', 'Bets'], ['wins', 'Wins'], ['losses', 'Losses']];
  const ACTIONS = [
    ['incBetPct', 'Increase bet by %'], ['decBetPct', 'Decrease bet by %'],
    ['addBet', 'Add to bet (IDR)'], ['subBet', 'Subtract from bet (IDR)'], ['setBet', 'Set bet (IDR)'],
    ['incChancePct', 'Increase win chance by %'], ['decChancePct', 'Decrease win chance by %'],
    ['addChance', 'Add to win chance'], ['subChance', 'Subtract from win chance'], ['setChance', 'Set win chance'],
    ['switch', 'Switch over/under'], ['resetBet', 'Reset bet amount'], ['resetChance', 'Reset win chance'],
    ['stop', 'Stop autobet'],
  ];
  const NO_VALUE_ACTIONS = ['switch', 'resetBet', 'resetChance', 'stop'];
  const DICE_ONLY_ACTIONS = ['incChancePct', 'decChancePct', 'addChance', 'subChance', 'setChance', 'switch', 'resetChance'];
  const MINES_ACTIONS = ACTIONS.filter((a) => !DICE_ONLY_ACTIONS.includes(a[0]));
  const MINES_STRATS = [['custom', 'Custom'], ['spam', 'Mines Ladder'], ['m148', 'Mines 1.48x'], ['live', 'Live-Cooking'], ['s30', '30 streak challenge'], ['stake', 'Stake Original Strategy']];
  const LIVE_MIN_SCORE = 6; // Live-Cooking: only tiles this long without a bomb can be picked
  const M148_STEPS = [{ factor: 1, tiles: 3 }, { factor: 1.5, tiles: 2 }, { factor: 2, tiles: 1 }];
  const M148_TIE = 5; // Mines 1.48x bets only when exactly this many tiles share the top heatmap score
  const NEW_RULE = () => ({ on: 'every', n: 1, of: 'losses', amt: 0, act: 'incBetPct', val: 100 });

  /* ------------------------------------------------------------------ *
   * 2. SETTINGS, SESSION & STATE
   * ------------------------------------------------------------------ */

  const DEFAULTS = {
    mode: 'simulation',   // 'simulation' (real 0-value bets, fake credit) or 'real'
    currency: 'idr',      // wallet the bets are placed in
    simBalance: 10000000, // simulation credit (IDR)
    strategy: 'custom',
    lStrat: 'custom',     // Limbo strategy
    lBaseBet: 0,          // Limbo base bet (IDR)
    lTarget: 2,           // Limbo Custom: target payout (x)
    lOnWin: 'reset', lOnWinPct: 0, lOnLoss: 'reset', lOnLossPct: 100,
    hTarget: 1000,        // Payout hunt: target payout (x)
    hBet: 800,            // Payout hunt: target bet (IDR), reached in 4 steps
    hPre: 400,            // Payout hunt: Rp 0 bets first
    hStage: 200,          // Payout hunt: bets per stage
    hNoStop: 'off',       // Payout hunt: on = after a hit, start again from the pre-roll
    hPlan: 500,           // Streak check: planned hunts
    hRiskPct: 5,          // Streak check: accepted chance of a wipe-out (%)
    hShowCheck: false,    // Streak check: table shown
    cStrat: 'manual',     // Crash strategy
    cBaseBet: 0,          // Crash Acund 1.48x base bet (IDR)
    cAmount: 0,           // Crash Manual: bet amount (IDR)
    cAuto: 2,             // Crash Manual: auto cashout (x, 0 = off)
    baseBet: 0,           // IDR
    condition: 'above',
    target: 50.5,
    chance: 49.5,         // always kept in sync with target
    onWin: 'reset',
    onWinPct: 0,
    onLoss: 'reset',
    onLossPct: 100,
    stopProfit: 0,        // IDR per run, 0 = off
    stopLoss: 0,          // IDR per run, required for real-money bets
    trailingStop: 0,      // IDR per run, 0 = off; only once the run has been in profit
    maxBet: 0,            // IDR, 0 = off
    maxBets: 0,           // max roll number, 0 = no limit
    speed: 'normal',      // 'normal' (wait for Stake) or 'max' (5 at once, fixed bet only)
    autoSeed: 0,          // change seed every N rolls (0 = off)
    keepAlive: 'off',     // 'on' = play near-silent audio while running so the browser keeps the tab alive
    wagerBet: 2000,       // Acund Wager mode: bet at 99% (IDR)
    wagerLimit: 10000,    // switch to recovery when wager loss goes above this (IDR)
    recoveryBase: 400,    // (old) Acund 1.48x recovery base; no longer used
    recoveryTarget: 100,  // Acund Wager mode: Mines Ladder target per recovery ladder (IDR)
    game: 'dice',         // 'dice' or 'mines'
    mMines: 3,            // Mines: number of mines
    mBaseBet: 0,          // Mines: base bet (IDR)
    mOnWin: 'reset', mOnWinPct: 0, mOnLoss: 'reset', mOnLossPct: 100,
    mPick: 'manual',      // 'manual' (your tiles) or 'heatmap' (greenest tiles)
    mHeatN: 5,            // heatmap: how many tiles
    mRank: 1,             // heatmap rank: 1 = highest scores, 2 = start from the 2nd highest, … (up to 5)
    s30Tiles: 2,          // 30 streak challenge: tiles to open
    s30Target: 30,        // 30 streak challenge: wins in a row to finish
    mSelected: [6, 8, 12, 16, 18], // manual tiles (0–24)
    mStrat: 'custom',     // Mines strategy: 'custom', 'spam', 'm148' or 'stake'
    mTarget: 1000,        // Mines Ladder: target profit per win (IDR)
    mLiveMax: 8,          // Live-Cooking: max tiles you can pick
    mLive: [],            // Live-Cooking: tiles you picked
    mStakeName: '',       // Mines Stake Original Strategy
    mStakeRules: [{ on: 'every', n: 1, of: 'losses', amt: 0, act: 'incBetPct', val: 100 }, { on: 'every', n: 1, of: 'wins', amt: 0, act: 'resetBet', val: 0 }],
    chatOn: 'on',         // Send bet to chat (real mode only)
    chatPhrases: 'Mantapp edd\nAhh skem lah ed\nHijaukan edd\nTing ka pliss ed\nGaspoll edd\nBismillah cuan ed\nIjo ijo ijoo ed\nSikat terus ed\nPelan pelan ed\nHoki dikit lah ed\nLanjutt ed\nGacor ed\nAyo naik lagi ed\nCuan tipis tipis ed\nSantuy dulu ed\nGaskeun edd\nSabar sabar ed\nJangan merah dong ed\nTolong ijoin ed\nSekali lagi ed\nMantul ed\nRejeki anak soleh ed\nPecah kan ed\nNanggung ed\nAyo balik modal ed\nKasih paham ed\nLumayan buat ngopi ed\nWaduh tipis ed\nGass terus jangan kendor ed\nSemoga hoki hari ini ed',
    stakeName: '',        // Stake Original Strategy: name in the editor
    stakeRules: [NEW_RULE(), Object.assign(NEW_RULE(), { of: 'wins', act: 'resetBet' })],
  };

  const savedCfg = GM_getValue('cfg', {});
  let cfg = Object.assign({}, DEFAULTS, savedCfg);
  if (!cfg.v08) { cfg.currency = 'idr'; cfg.v08 = true; }
  if (!WALLETS.some((w) => w[0] === cfg.currency)) cfg.currency = 'idr';
  if (!STRATEGIES.some((s) => s[0] === cfg.strategy)) cfg.strategy = 'custom';
  if (!('target' in savedCfg)) cfg.target = cfg.condition === 'above' ? 100 - cfg.chance : cfg.chance;
  if (!Array.isArray(cfg.stakeRules)) cfg.stakeRules = DEFAULTS.stakeRules;
  if (!Array.isArray(cfg.mSelected)) cfg.mSelected = DEFAULTS.mSelected;
  if (!Array.isArray(cfg.mStakeRules)) cfg.mStakeRules = DEFAULTS.mStakeRules;
  if (!Array.isArray(cfg.mLive)) cfg.mLive = [];
  if (!MINES_STRATS.some((m) => m[0] === cfg.mStrat)) cfg.mStrat = 'custom';
  if (!GAMES.some((g) => g[0] === cfg.game)) cfg.game = 'dice';
  if (!LIMBO_STRATS.some((m) => m[0] === cfg.lStrat)) cfg.lStrat = 'custom';
  if (!CRASH_STRATS.some((m) => m[0] === cfg.cStrat)) cfg.cStrat = 'manual';
  cfg.mMines = String(cfg.mMines);
  // Simulation and Real each remember their own amounts (bets, targets, limits).
  const AMOUNT_KEYS = ['baseBet', 'wagerBet', 'wagerLimit', 'recoveryTarget', 'mBaseBet', 'mTarget', 'lBaseBet', 'hBet',
    'cBaseBet', 'cAmount', 'stopProfit', 'stopLoss', 'trailingStop', 'maxBet'];
  const amtKey = (mode) => (mode === 'real' ? 'amtReal' : 'amtSim');
  const amountsNow = () => Object.fromEntries(AMOUNT_KEYS.map((k) => [k, cfg[k]]));
  if (!cfg.amtSim || typeof cfg.amtSim !== 'object') cfg.amtSim = amountsNow();
  if (!cfg.amtReal || typeof cfg.amtReal !== 'object') cfg.amtReal = amountsNow();
  const saveCfg = () => { cfg[amtKey(cfg.mode)] = amountsNow(); GM_setValue('cfg', cfg); };

  // Saved Stake Original Strategies, one list per game: { name: { rules } }
  const stratsByGame = { dice: GM_getValue('strats', {}), mines: GM_getValue('stratsMines', {}) };
  const S = () => stratsByGame[cfg.game === 'mines' ? 'mines' : 'dice']; // builder: Dice and Mines only
  const saveStrats = () => GM_setValue(cfg.game === 'mines' ? 'stratsMines' : 'strats', S());
  const RK = () => (cfg.game === 'mines' ? 'mStakeRules' : 'stakeRules');   // rules in the editor
  const NK = () => (cfg.game === 'mines' ? 'mStakeName' : 'stakeName');     // name in the editor
  const curActions = () => (cfg.game === 'mines' ? MINES_ACTIONS : ACTIONS);

  // Session = what the graph, records and stats show. Keeps adding until Reset.
  const NEW_SESSION = () => ({
    bets: 0, wins: 0, losses: 0, wagered: 0, profit: 0, pts: [[0, 0]],
    streak: 0, maxWin: 0, maxLose: 0, peak: 0, trough: 0,
  });
  const SESS_KEY = 'sessAll'; // one graph, records and stats for all games
  function loadSess() {
    const saved = GM_getValue(SESS_KEY, {});
    const x = Object.assign(NEW_SESSION(), saved);
    if (!('peak' in saved)) for (const p of x.pts) { x.peak = Math.max(x.peak, p[1]); x.trough = Math.min(x.trough, p[1]); }
    return x;
  }
  const sharedSess = loadSess();
  const sessions = Object.fromEntries(GAME_IDS.map((g) => [g, sharedSess])); // every game uses the same session
  let sess = sharedSess;
  let sessDirty = 0;
  const saveSess = () => { GM_setValue(SESS_KEY, sess); sessDirty = 0; };
  let maxBetAll = Number(GM_getValue('maxBetAll', 0)) || 0; // biggest single bet in Dice or Mines (since Reset)
  // Every bet since Reset from all games (last 20.000), saved so it survives reloads (for Export CSV).
  const EXP_KEY = 'expAll';
  const sharedExports = GM_getValue(EXP_KEY, []);
  const exportsByGame = { all: sharedExports };
  let exportRows = sharedExports;
  let expDirty = false, expSavedAt = 0;
  function saveExports(force) {
    if (!expDirty) return;
    if (!force && performance.now() - expSavedAt < 10000) return;
    saveSess(); // stats and bet list are always saved together, so a reload can't split them
    GM_setValue(EXP_KEY, sharedExports);
    expDirty = false; expSavedAt = performance.now();
  }
  // Leaving or backgrounding the page: save everything now, so a reload never drops bets.
  window.addEventListener('pagehide', () => { saveSess(); saveExports(true); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { saveSess(); saveExports(true); } });

  // Mines heatmap: games since each tile's last bomb (reset by Reset and by a seed change).
  const NEW_HEAT = () => ({ since: new Array(TILES).fill(0), bombed: new Array(TILES).fill(false), games: 0 });
  let heat = GM_getValue('heat2', null);
  if (!heat || !Array.isArray(heat.since) || heat.since.length !== TILES) heat = NEW_HEAT();
  const saveHeat = () => GM_setValue('heat2', heat);
  function resetHeat() {
    heat = NEW_HEAT();
    saveHeat();
    state.heatGen++;
    state.preheat = 0;   // the run loop starts a fresh pre-heat when the heatmap is empty
    state.lastPicks = [];
    if (state.m148) state.m148.picks = [];
    renderGrid();
  }
  // Add one finished game's mine positions: bombed tile → 0, every other tile +1.
  function updateHeat(r, bet) {
    if (bet.gen !== state.heatGen || r.mines.length !== bet.mines) return; // heatmap was reset meanwhile
    for (let i = 0; i < TILES; i++) {
      if (r.mines.includes(i)) { heat.since[i] = 0; heat.bombed[i] = true; } else heat.since[i]++;
    }
    heat.games++;
    saveHeat();
  }

  const state = {
    running: false, active: 0, inflight: 0, doneResolve: null,
    bets: 0, profit: 0, runPeak: 0, errors: 0, streak: 0,
    customBet: 0, mBet: 0, acund: { step: 0, base: 0 }, lossRun: 0, lastPicks: [],
    preheat: 0, heatGen: 0, // Mines pre-heat games left; heat generation (changes on every heatmap reset)
    spam: { tiles: [], spent: 0 },                 // Mines Ladder
    m148: { step: 0, base: 0, picks: [], shown: [] }, // Mines 1.48x (shown = last chosen tiles, kept outlined)
    s30: null,                                     // 30 streak challenge
    mstake: null,                                  // Mines Stake Original Strategy
    limited: false,                                // Max roll number counting down
    wager: { recovering: false, loss: 0, bonus: false, gain: 0, ladder: { tiles: [], spent: 0 } },
    lBet: 0, lAcund: { step: 0, base: 0 }, lRes: [],          // Limbo
    hunt: { placed: 0, spent: 0, best: 0, hit: false },       // Limbo Payout hunt
    cAcund: { step: 0, base: 0 },                             // Crash Acund 1.48x
    stake: null,
    rollsSinceSeed: 0, seedAuto: false, seedPending: false, seedBusy: false,
    simBalance: 0, startedAt: 0, rttSum: 0, rttCount: 0,
    rate: 0, rateRun: 0,              // IDR per coin (crypto wallets, from CoinGecko)
    balance: null, balanceErr: false, // real wallet balance, in the wallet's currency
  };

  const isSim = () => cfg.mode === 'simulation';
  const isMines = () => cfg.game === 'mines';
  const minesN = () => Math.max(1, Math.min(24, parseInt(cfg.mMines, 10) || 3));
  const isDice = () => cfg.game === 'dice';
  const isLimbo = () => cfg.game === 'limbo';
  const isCrash = () => cfg.game === 'crash';
  const isAcund = () => isDice() && cfg.strategy === 'acund148';
  const isWager = () => isDice() && cfg.strategy === 'wager';
  const isStake = () => isDice() && cfg.strategy === 'stake';
  const lStratLabel = () => (LIMBO_STRATS.find((m) => m[0] === cfg.lStrat) || [0, cfg.lStrat])[1];
  const cStratLabel = () => (CRASH_STRATS.find((m) => m[0] === cfg.cStrat) || [0, cfg.cStrat])[1];
  const isIdr = () => cfg.currency === 'idr';
  const walletName = () => cfg.currency.toUpperCase();
  const mStratLabel = () => (MINES_STRATS.find((m) => m[0] === cfg.mStrat) || [0, cfg.mStrat])[1];
  const stratLabel = () => (isLimbo() ? `Limbo ${lStratLabel()}` : isCrash() ? `Crash ${cStratLabel()}` : isMines() ? (/^Mines/.test(mStratLabel()) ? mStratLabel() : `Mines ${mStratLabel()}`) : (STRATEGIES.find((s) => s[0] === cfg.strategy) || [0, cfg.strategy])[1]);
  const usesPick = () => cfg.mStrat === 'custom' || cfg.mStrat === 'stake'; // strategies where you choose tiles

  /* ------------------------------------------------------------------ *
   * 3. HELPERS
   * ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const round8 = (n) => Math.round(n * 1e8) / 1e8;
  const round4 = (n) => Math.round(n * 1e4) / 1e4;
  const round2 = (n) => Math.round(n * 100) / 100;
  const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

  // Indonesian number style: 2.487.350 and 1.234,5
  const num = (n, d = 2) => Number(n).toLocaleString('id-ID', { maximumFractionDigits: d });
  const idr = (n) => (n < 0 ? '-' : '') + 'Rp ' + num(Math.abs(n));
  const signed = (s, n) => (n > 0 ? '+' : '') + s;
  const xMult = (m) => 'x' + Number(m).toFixed(2);
  const clock = () => new Date().toLocaleTimeString('en-GB');
  const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fileSafe = (t) => String(t).replace(/[^\p{L}\p{N} ._-]/gu, '').trim() || 'strategy';

  const randomSeed = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  const rid = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

  // above: win if result > target → chance = 100 - target
  // below: win if result < target → chance = target
  const chanceFromTarget = (cond, t) => round4(cond === 'above' ? 100 - t : t);
  const targetFromChance = (cond, c) => round4(cond === 'above' ? 100 - c : c);
  const multiplierFor = (chance) => Math.floor((99 / chance) * 1e4) / 1e4; // 1% house edge
  const combos = (n, k) => { let r = 1; for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1); return r; };
  const minesChance = (m, k) => combos(TILES - m, k) / combos(TILES, k);            // all k tiles safe
  const minesMult = (m, k) => Math.floor((0.99 / minesChance(m, k)) * 1e4) / 1e4;

  function toWallet(idrAmount, rate) {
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

  // Bet requests also ask for Stake's public bet ID ("iid"); if Stake refuses that field, stop asking.
  let noIid = false;
  async function betGql(body) {
    if (!noIid) {
      try { return await gql(Object.assign({}, body, { query: body.query.replace(/\bid (?=amount|active)/, 'id iid ') })); }
      catch (e) { if (!/iid/i.test(e.message || '')) throw e; noIid = true; }
    }
    return gql(body);
  }
  // Stake's public bet number comes from the recent-bets list; matched to our bets by their internal id.
  const iidMap = {};
  let iidState = 'unknown'; // 'unknown' | 'ok' | 'none'
  const IID_QUERY = `query OEHouseBets($limit: Int, $offset: Int) { user { id houseBetList(limit: $limit, offset: $offset) { iid bet { ... on CasinoBet { id } } } } }`;
  const IID_PAGE = 50, IID_MAX_PAGES = 20; // up to 1.000 recent bets per check
  const iidTries = {};                     // bets that couldn't be found yet (given up after 3 checks)
  let iidBusy = false, iidChain = Promise.resolve();
  // Export waits for a lookup already running, then checks again.
  function fetchBetNumbers() { iidChain = iidChain.then(lookupBetNumbers, lookupBetNumbers); return iidChain; }
  async function lookupBetNumbers() {
    if (iidState === 'none') return;
    const pending = new Set();
    for (const row of sharedExports) {
      const id = row[10];
      if (id && !/^\d+$/.test(id) && (iidTries[id] || 0) < 3) pending.add(id);
    }
    if (!pending.size) return;
    iidBusy = true;
    try {
      for (let page = 0; page < IID_MAX_PAGES && pending.size; page++) {
        const d = await gql({ query: IID_QUERY, variables: { limit: IID_PAGE, offset: page * IID_PAGE } });
        const list = (d && d.user && d.user.houseBetList) || [];
        for (const b of list) if (b && b.iid && b.bet && b.bet.id) {
          iidMap[b.bet.id] = String(b.iid).replace(/^[a-z]+:/i, '');
          pending.delete(b.bet.id);
        }
        iidState = 'ok';
        if (list.length < IID_PAGE) break; // reached the end of Stake's list
      }
      let changed = false;
      for (const row of sharedExports) {
        if (row[10] && iidMap[row[10]]) { row[10] = iidMap[row[10]]; changed = true; }
      }
      for (const id of pending) iidTries[id] = (iidTries[id] || 0) + 1;
      if (changed) { expDirty = true; saveExports(false); }
    } catch (e) {
      if (iidState === 'unknown') log("Stake bet numbers aren't available here; the CSV keeps Stake's internal bet ids", 'warn');
      if (iidState === 'unknown') iidState = 'none';
    }
    iidBusy = false;
  }
  // Runs with the screen off too (keep-alive keeps the page awake).
  setInterval(() => { if (state.running && !iidBusy) fetchBetNumbers(); }, 10000);
  const betIdOf = (x) => (x && x.iid ? String(x.iid).replace(/^[a-z]+:/i, '') : (x && x.id) || '');
  const fmtBetId = (id) => (/^\d+$/.test(id) ? Number(id).toLocaleString('en-US') : id);

  async function gql(body) {
    const token = getToken();
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-access-token'] = token;
    const res = await fetch(API, { method: 'POST', credentials: 'include', headers, body: JSON.stringify(body) });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json || (json.errors && json.errors.length)) throw new Error(errorText(json, res));
    return json.data;
  }

  // --- Send bet to chat -------------------------------------------------------------
  // The script learns how Stake sends a chat message (request + room) from one message
  // you send by hand, then reuses it with "<phrase> casino:<bet number>".
  let chatTpl = GM_getValue('chatTpl', null); // { via: 'http' | 'ws', frame, path }
  let chatSocket = null, chatSending = false, chatNextAt = 0, chatLastPhrase = -1;
  const MSG_KEYS = /^(message|text|content|body|msg|messageText|chatMessage)$/i;
  const chatSeenNames = new Set();
  function findMsgPath(o, path = []) {
    if (!o || typeof o !== 'object') return null;
    for (const [k, v] of Object.entries(o)) {
      if (typeof v === 'string' && MSG_KEYS.test(k) && v.trim()) return path.concat(k);
    }
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') { const r = findMsgPath(v, path.concat(k)); if (r) return r; }
    }
    return null;
  }
  function learnChat(data, via, sock) {
    if (chatSending) return;
    let b;
    try { b = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { return; }
    for (const it of Array.isArray(b) ? b : [b]) {
      if (!it || typeof it !== 'object') continue;
      const pl = it.payload && typeof it.payload === 'object' ? it.payload : null;
      const q = it.query || (pl && pl.query) || '';
      const op = it.operationName || (pl && pl.operationName) || ((q.match(/^\s*(?:mutation|query|subscription)\s+(\w+)/) || [])[1]) || '';
      const vars = it.variables || (pl && pl.variables);
      if ((!chatTpl || (cfg.game === 'crash' && (!crashTpl || !crashCashTpl))) && (q || op) && chatSeenNames.size < 80) {
        const nm = (op || q.trim().split(/[\s({]/)[0] || '?') + (via === 'ws' ? ' (live)' : '');
        if (!chatSeenNames.has(nm)) { chatSeenNames.add(nm); log(`Seen request: ${nm}`, 'info'); }
      }
      if (!vars || /^\s*(query|subscription)\b/i.test(q)) continue;
      if (!/chat|message|msg/i.test(q + ' ' + op)) continue;
      const vp = findMsgPath(vars);
      if (!vp) continue;
      if (via === 'ws') chatSocket = sock;
      if (chatTpl) return; // already set up (tap Re-learn to change the room)
      const path = (it.variables ? ['variables'] : ['payload', 'variables']).concat(vp);
      chatTpl = { via, frame: it, path, op };
      GM_setValue('chatTpl', chatTpl);
      log(`Chat set up (${op || 'chat message'}): bet messages will go to this chat room`, 'info');
      if (typeof renderChatInfo === 'function') renderChatInfo();
      return;
    }
  }
  function latestBetNumber() {
    let best = null;
    const rows = sharedExports;
    for (let i = rows.length - 1; i >= 0; i--) if (/^\d+$/.test(rows[i][10] || '')) { best = rows[i]; break; }
    return best ? best[10] : '';
  }
  function pickPhrase() {
    const list = String(cfg.chatPhrases || '').split('\n').map((x) => x.trim()).filter(Boolean);
    if (!list.length) return '';
    let i = Math.floor(Math.random() * list.length);
    if (list.length > 1 && i === chatLastPhrase) i = (i + 1 + Math.floor(Math.random() * (list.length - 1))) % list.length;
    chatLastPhrase = i;
    return list[i];
  }
  async function sendChatBet() {
    const id = latestBetNumber(), phrase = pickPhrase();
    if (!id || !phrase || !chatTpl) return;
    const text = `${phrase} casino:${id}`;
    const frame = JSON.parse(JSON.stringify(chatTpl.frame));
    let o = frame;
    for (const k of chatTpl.path.slice(0, -1)) o = o[k];
    o[chatTpl.path[chatTpl.path.length - 1]] = text;
    chatSending = true;
    try {
      if (chatTpl.via === 'ws') {
        if (!chatSocket || chatSocket.readyState !== 1) throw new Error('chat connection not open (send one message by hand to reconnect)');
        if ('id' in frame) frame.id = 'oe' + Date.now();
        chatSocket.send(JSON.stringify(frame));
      } else {
        await gql(frame);
      }
      log(`Chat: ${text}`, 'info');
    } catch (e) {
      log(`Chat message failed: ${e.message}`, 'warn');
    }
    chatSending = false;
  }
  const chatReady = () => cfg.chatOn === 'on' && !isSim() && state.running && !!chatTpl;
  function renderChatInfo() {
    const el = document.getElementById('dab-chatInfo');
    if (!el) return;
    let t;
    if (cfg.chatOn !== 'on') t = 'Chat: off';
    else if (!chatTpl) t = 'Not set up: send one message by hand in the Indonesian chat room';
    else if (isSim()) t = 'Chat: real mode only';
    else if (!state.running) t = 'Chat ready: sends while running';
    else {
      const left = Math.max(0, Math.round((chatNextAt - Date.now()) / 1000));
      t = `Next chat message in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    }
    el.textContent = t;
  }
  function chatTick() {
    if (!chatReady()) { chatNextAt = 0; renderChatInfo(); return; }
    const wait = () => Date.now() + (120 + Math.random() * 180) * 1000; // 2–5 minutes
    if (!chatNextAt) chatNextAt = wait();
    else if (Date.now() >= chatNextAt) { chatNextAt = wait(); sendChatBet(); }
    renderChatInfo();
  }
  setInterval(() => chatTick(), 1000);

  // --- Crash ------------------------------------------------------------------------
  // Bets: learned from one Crash bet (and one cash out) you place by hand on Stake.
  // Rounds: read from Stake's live messages (crash point = when the round ended).
  // Your result follows from the crash point: crash point ≥ your cashout = win.
  let crashTpl = GM_getValue('crashTpl', null);       // { via, frame, amount, cashout, ident, currency }
  let crashCashTpl = GM_getValue('crashCashTpl', null); // { via, frame, ident }
  const CR = {
    phase: 'unknown', mult: 1, runAt: 0, endAt: 0, lastId: null, hist: [],
    live: null,      // your bet that Stake accepted (current or next round)
    want: null,      // a bet waiting to be sent: { amount, cashout, extra } — sent when Stake opens the next round
    nextTry: 0, trying: false, failLogged: 0, openSeen: 0, lastRes: null, prevEndAt: 0, roundNo: 0, lastMsgAt: 0,
    rates: GM_getValue('crashRates', []), fieldsLogged: false,
    sock: null, shapes: new Set(), lastWsEnd: 0, sending: false, wsStatusAt: 0, wsMultAt: 0,
  };
  // Without a countdown signal from Stake, guess: bets open 1,5 s after a crash, for ~5 s.
  const GUESS_OPEN = 1500, GUESS_CLOSE = 6500;
  const findKeyPath = (o, re, path = [], depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 6) return null;
    for (const k of Object.keys(o)) if (re.test(k)) return path.concat(k);
    for (const [k, v] of Object.entries(o)) if (v && typeof v === 'object') { const r = findKeyPath(v, re, path.concat(k), depth + 1); if (r) return r; }
    return null;
  };
  const setPath = (o, path, v) => { for (const k of path.slice(0, -1)) o = o[k]; o[path[path.length - 1]] = v; };
  function learnCrash(data, via, sock) {
    if (CR.sending) return;
    let b;
    try { b = typeof data === 'string' ? JSON.parse(data) : data; } catch (e) { return; }
    for (const it of Array.isArray(b) ? b : [b]) {
      if (!it || typeof it !== 'object') continue;
      const pl = it.payload && typeof it.payload === 'object' ? it.payload : null;
      const q = it.query || (pl && pl.query) || '';
      const op = it.operationName || (pl && pl.operationName) || '';
      const txt = q + ' ' + op;
      if (/^\s*(query|subscription)\b/i.test(q) || !/crash/i.test(txt)) continue;
      const vk = it.variables ? 'variables' : pl && pl.variables ? 'payload' : null;
      if (!vk) continue;
      const vars = vk === 'variables' ? it.variables : pl.variables;
      const base = vk === 'variables' ? ['variables'] : ['payload', 'variables'];
      const rel = (re) => { const r = findKeyPath(vars, re); return r ? base.concat(r) : null; };
      if (via === 'ws') CR.sock = sock;
      if (/cash\s*out|cashout/i.test(op) || /mutation\s+\w*cash\s*out/i.test(q) || (/cashout/i.test(q) && !rel(/^amount$/i))) {
        if (!crashCashTpl) {
          crashCashTpl = { via, frame: it, ident: rel(/identifier/i) };
          GM_setValue('crashCashTpl', crashCashTpl);
          log(`Crash cash out set up (${op || 'cashout'})`, 'info');
        }
        continue;
      }
      const amount = rel(/^amount$/i);
      if (!amount) continue;
      if (!crashTpl) {
        crashTpl = { via, frame: it, amount, cashout: rel(/cash_?out/i), ident: rel(/identifier/i), currency: rel(/^currency$/i) };
        GM_setValue('crashTpl', crashTpl);
        log(`Crash bets set up (${op || 'crash bet'})${crashTpl.cashout ? '' : ': no auto cashout field seen'}`, 'info');
      }
    }
  }
  // Walk a live message for Crash round data.
  function onLiveMsg(data, sock) {
    if (cfg.game !== 'crash' || typeof data !== 'string' || data.indexOf('rash') < 0) return;
    let o;
    try { o = JSON.parse(data); } catch (e) { return; }
    const seen = [];
    (function walk(x, path, d) {
      if (!x || typeof x !== 'object' || d > 9) return;
      const keys = Object.keys(x);
      const cp = keys.find((k) => /^crash_?point$/i.test(k));
      const st = keys.find((k) => /^status$/i.test(k));
      const mk = keys.find((k) => /^(multiplier|currentMultiplier)$/i.test(k));
      if (cp || (st && mk)) {
        if (!CR.fieldsLogged) { CR.fieldsLogged = true; log(`Crash round fields: ${keys.join(', ').slice(0, 160)}`, 'info'); }
        const sk = keys.find((k) => /^(startTime|startedAt|start_time|startAt)$/i.test(k));
        const ek = keys.find((k) => /^(elapsed|elapsedTime|timeElapsed)$/i.test(k));
        seen.push({ cp: cp ? Number(x[cp]) : null, status: st ? String(x[st]) : '', mult: mk ? Number(x[mk]) : null, id: x.id || null, path,
          start: sk ? x[sk] : null, elapsed: ek ? Number(x[ek]) : null });
      }
      for (const k of keys) if (x[k] && typeof x[k] === 'object') walk(x[k], path + '.' + k, d + 1);
    })(o, '', 0);
    if (!seen.length) {
      const sig = Object.keys(o).join(',') + '|' + (o.payload && o.payload.data ? Object.keys(o.payload.data).join(',') : '');
      if (CR.shapes.size < 6 && !CR.shapes.has(sig)) { CR.shapes.add(sig); log(`Crash message seen (no round data): ${sig.slice(0, 80)}`, 'info'); }
      return;
    }
    CR.lastMsgAt = Date.now();
    for (const e of seen) {
      const s = e.status.toLowerCase();
      if (e.mult && e.mult >= 1 && isFinite(e.mult)) { CR.mult = e.mult; CR.wsMultAt = Date.now(); }
      if (s) CR.wsStatusAt = Date.now();
      if (/progress|running|start(ed)?$|active|flying/.test(s) && CR.phase !== 'running') { CR.phase = 'running'; CR.runAt = Date.now(); CR.roundNo++; }
      if (CR.phase === 'running') { // Stake's own timing, when it sends it, beats our guess
        const st0 = e.start != null ? (typeof e.start === 'number' ? (e.start < 1e12 ? e.start * 1000 : e.start) : Date.parse(e.start)) : NaN;
        if (isFinite(st0) && Date.now() - st0 >= 0 && Date.now() - st0 < MAX_EST_MS) CR.runAt = st0;
        else if (e.elapsed != null && isFinite(e.elapsed) && e.elapsed >= 0) CR.runAt = Date.now() - (e.elapsed < 1000 && e.elapsed % 1 ? e.elapsed * 1000 : e.elapsed);
      }
      else if (/pending|starting|waiting|betting|countdown|idle/.test(s)) { CR.phase = 'betting'; CR.openSeen = Date.now(); }
      const ended = e.cp != null && isFinite(e.cp) && e.cp >= 1 && (!s || /complete|crash|end|finish|over|bust/.test(s) || (CR.phase === 'running' && e.cp <= CR.mult + 0.01));
      if (ended) { CR.lastWsEnd = Date.now(); onCrashEnd(e.cp, e.id); }
    }
    crashCheckAuto();
    crashTryBet();
  }
  // Fallback when no live round data shows up: ask Stake for the latest finished round.
  const CRASH_LIST = `query OECrashList { crashGameList(limit: 1, offset: 0) { id crashpoint } }`;
  let crashPollBusy = false;
  const CP = { failSince: 0, nextAt: 0, warned: false, lastErr: '' };
  async function pollCrash() {
    if (cfg.game !== 'crash' || crashPollBusy) return;
    if (Date.now() - CR.lastWsEnd < 30000) return; // live messages are working
    if (Date.now() < CP.nextAt) return;              // backing off after failures
    crashPollBusy = true;
    try {
      const d = await gql({ query: CRASH_LIST });
      const g = d && d.crashGameList && d.crashGameList[0];
      if (!g || g.id == null || g.crashpoint == null) throw new Error('no round in the answer');
      if (CP.warned) log('Crash: reading rounds again', 'info');
      CP.failSince = 0; CP.warned = false; CP.nextAt = 0;
      if (CR.lastId == null) { CR.lastId = g.id; CR.phase = 'running'; } // first look: just remember it
      else onCrashEnd(Number(g.crashpoint), g.id);
    } catch (e) {
      // Never give up: retry every 1,5 s, then every 5 s; warn once after 30 s of failures.
      const now = Date.now();
      if (!CP.failSince) CP.failSince = now;
      CP.lastErr = String((e && e.message) || e || 'unknown error').slice(0, 140);
      if (now - CP.failSince >= 10000) CP.nextAt = now + 5000;
      if (!CP.warned && now - CP.failSince >= 30000) {
        CP.warned = true;
        log(`Crash: can't read rounds from Stake (${CP.lastErr}). Still trying; send me a screenshot if this stays`, 'warn');
      }
    }
    crashPollBusy = false;
  }
  setInterval(pollCrash, 1500);

  function onCrashEnd(point, id) {
    const now = Date.now();
    if (id != null && id === CR.lastId) return;
    if (id == null && now - CR.endAt < 2500) return; // same round seen twice
    if (CR.phase === 'running' && CR.runAt && point >= 1.2) { // learn Stake's real speed from this round
      const t = now - CR.runAt;
      if (t > 1000 && t < 300000) {
        CR.rates.push(Math.log(point) / t);
        if (CR.rates.length > 20) CR.rates.shift();
        GM_setValue('crashRates', CR.rates);
      }
    }
    CR.prevEndAt = CR.endAt;
    CR.lastId = id; CR.endAt = now; CR.phase = 'betting'; CR.mult = point; CR.lastMsgAt = now;
    CR.hist.unshift(point); if (CR.hist.length > 12) CR.hist.length = 12;
    const L = CR.live; // accepted after the previous crash, so it played the round that just ended
    if (L && !L.settled) { const at = L.cashedAt || L.cashout; crashSettle(L, at > 0 && point >= at, at, point); }
    if (L) L.point = point;
    CR.live = null;
    if (state.running && cfg.cStrat === 'acund' && !CR.want) crashAcundBet();
    renderCrash();
  }
  // Is Stake taking bets for the next round right now?
  function betOpen() {
    if (CR.phase !== 'betting') return false;
    const now = Date.now();
    if (now - CR.openSeen < 2500) return true;           // Stake says the countdown is on
    return now - CR.endAt > GUESS_OPEN && now - CR.endAt < GUESS_CLOSE; // otherwise try from 1,5 s after the crash (refusals are retried)
  }
  // Send the waiting bet once Stake opens the round; if refused, retry every second.
  async function crashTryBet() {
    const W = CR.want;
    if (!W || CR.trying || (CR.live && !CR.live.settled) || !betOpen() || Date.now() < CR.nextTry) return;
    CR.trying = true;
    const ok = await crashBet(W.amount, W.cashout, W.extra, CR.failLogged === CR.endAt);
    CR.trying = false;
    if (ok) { if (CR.want === W) CR.want = null; }
    else { CR.failLogged = CR.endAt; CR.nextTry = Date.now() + 1000; }
    renderCrash();
  }
  // Auto cashout passed (live multiplier from Stake): the bet is won now.
  function crashCheckAuto() {
    const L = CR.live;
    if (!L || L.settled || L.cashedAt || !(L.cashout > 0) || CR.phase !== 'running') return;
    if (Date.now() - CR.wsMultAt > 1500 || CR.mult < L.cashout) return;
    L.early = true;
    crashSettle(L, true, L.cashout, null);
    if (state.running && cfg.cStrat === 'acund' && !CR.want) crashAcundBet(); // next step waits for the next round
    renderCrash();
  }

  async function crashSend(amount, cashout) {
    if (isSim()) return; // simulation: watch only
    if (!crashTpl) throw new Error('place one Crash bet by hand on Stake first');
    const frame = JSON.parse(JSON.stringify(crashTpl.frame));
    setPath(frame, crashTpl.amount, toWallet(amount, state.rateRun || state.rate));
    if (crashTpl.cashout) setPath(frame, crashTpl.cashout, cashout > 0 ? cashout : null);
    if (crashTpl.ident) setPath(frame, crashTpl.ident, rid());
    if (crashTpl.currency) setPath(frame, crashTpl.currency, cfg.currency);
    CR.sending = true;
    try {
      if (crashTpl.via === 'ws') {
        if (!CR.sock || CR.sock.readyState !== 1) throw new Error('Crash connection not open: place one bet by hand again');
        if ('id' in frame) frame.id = 'oe' + Date.now();
        CR.sock.send(JSON.stringify(frame));
      } else await gql(frame);
    } finally { CR.sending = false; }
  }
  async function crashBet(amount, cashout, extra, quiet) {
    const L = Object.assign({ amount: minBet(round2(amount)), cashout: cashout > 0 ? round2(cashout) : 0, settled: false, cashedAt: 0 }, extra || {});
    try { await crashSend(L.amount, L.cashout); }
    catch (e) { return false; } // Stake not taking bets yet: retried every second, no log
    CR.live = L;
    if (isSim() && !state.running) cfg.simBalance = round2(cfg.simBalance - L.amount);
    if (isSim() && state.running) state.simBalance = round2(state.simBalance - L.amount);
    renderCrash();
    return true;
  }
  function crashSettle(L, won, at, point) {
    L.settled = true;
    const mult = won ? at : 0;
    L.mult = mult; L.net = round2(L.amount * mult - L.amount);
    CR.lastRes = { won, mult, net: L.net, step: L.step, point, at: Date.now(), round: CR.roundNo };
    const r = { amount: L.amount, wallet: 0, payout: round2(L.amount * mult), mult, won, result: point, betId: '' };
    if (isSim()) {
      if (state.running) state.simBalance = round2(state.simBalance + r.payout);
      else { cfg.simBalance = round2(cfg.simBalance + r.payout); saveCfg(); }
    } else setTimeout(refreshBalance, 1500);
    record(r, { game: 'crash', cond: 'crash', target: L.cashout || 'manual', amount: L.amount, step: L.step });
    saveSess(); expDirty = true; saveExports(true); // Crash is slow: save after every bet
    if (L.step) acundAdvance(state.cAcund, won, cfg.cBaseBet);
    if (state.running) {
      if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) stop('profit target reached');
      else if (cfg.trailingStop > 0 && state.runPeak > 0 && state.profit <= state.runPeak - cfg.trailingStop) stop(`trailing stop (peak ${idr(state.runPeak)}, now ${signed(idr(state.profit), state.profit)})`);
      else if (state.limited && cfg.maxBets <= 0) stop('max roll number reached');
    }
    render();
  }

  // Acund 1.48x on Crash: one bet per round, auto cashout 1.48x / 1.29x / 1.13x.
  function crashAcundPlan() { const a = state.cAcund, st = X_ACUND[a.step]; return { amount: minBet(round2(a.base * st.factor)), cashout: st.x, step: a.step + 1, base: a.base }; }
  function crashAcundText() { const b = crashAcundPlan(); return `${idr(b.amount)}, cashout ${xMult(b.cashout)} (step ${b.step}, base ${idr(b.base)})`; }
  function crashRunStart() {
    CR.want = null;
    log(betOpen() ? 'Crash: betting this round' : 'Crash: waiting for the next round', 'info');
    crashAcundBet();
    renderCrash();
  }
  function crashAcundBet() {
    if (!state.running || cfg.cStrat !== 'acund' || CR.want || (CR.live && !CR.live.settled)) return;
    const b = crashAcundPlan();
    const worst = round2(state.profit - b.amount);
    if (cfg.maxBet > 0 && b.amount > cfg.maxBet) return stop('next bet ' + idr(b.amount) + ' is above max bet');
    if (cfg.stopLoss > 0 && worst < -cfg.stopLoss) return stop(`next bet ${idr(b.amount)} could cross stop-loss (${signed(idr(-cfg.stopLoss), -cfg.stopLoss)})`);
    if (cfg.trailingStop > 0 && state.runPeak > 0 && worst <= state.runPeak - cfg.trailingStop) return stop(`next bet ${idr(b.amount)} could cross trailing stop`);
    if (isSim() && b.amount > state.simBalance) return stop('not enough simulation balance');
    CR.want = { amount: b.amount, cashout: b.cashout, extra: { step: b.step, base: b.base } };
    crashTryBet();
  }

  // Manual
  function manualPlace() {
    const amt = minBet(round2(Math.max(0, cfg.cAmount || 0)));
    if (isSim() && amt > cfg.simBalance) return log('Not enough simulation balance', 'err');
    CR.want = { amount: amt, cashout: cfg.cAuto, extra: { manual: true } };
    crashTryBet();
  }
  async function manualCashout() {
    const L = CR.live;
    if (!L || L.settled || L.cashedAt || CR.phase !== 'running') return;
    const now = crashNow();
    if (now == null && isSim()) return log("Can't see the multiplier right now: wait for the next round", 'warn');
    const at = round2(now || 1);
    if (!isSim()) {
      if (!crashCashTpl) return log('Cash out once by hand on Stake to set up this button', 'warn');
      const frame = JSON.parse(JSON.stringify(crashCashTpl.frame));
      if (crashCashTpl.ident) setPath(frame, crashCashTpl.ident, rid());
      CR.sending = true;
      try {
        let res = null;
        if (crashCashTpl.via === 'ws') {
          if (!CR.sock || CR.sock.readyState !== 1) throw new Error('Crash connection not open');
          if ('id' in frame) frame.id = 'oe' + Date.now();
          CR.sock.send(JSON.stringify(frame));
        } else res = await gql(frame);
        const pm = res && findKeyPath(res, /^(payoutMultiplier|cashoutAt|multiplier)$/i);
        let m = at;
        if (pm) { let o = res; for (const k of pm) o = o[k]; if (Number(o) >= 1) m = Number(o); }
        crashSettle(L, true, m, null);
      } catch (e) { log('Cash out failed: ' + (e.message || e), 'err'); }
      CR.sending = false;
    } else { L.cashedAt = at; log(`Cashed out at ${xMult(at)} (counts if the round got there)`, 'info'); } // simulation: checked at the crash
    renderCrash();
  }
  // Current multiplier: from Stake's live messages, or estimated from when the round started.
  // null = unknown (no fresh start time): nothing is estimated then.
  const MAX_EST_MS = 120000; // a normal round is shorter than this
  function crashNow() {
    if (CR.phase !== 'running') return CR.mult;
    if (Date.now() - CR.wsMultAt < 1500) return CR.mult;
    const t = Date.now() - CR.runAt;
    if (!CR.runAt || t < 0 || t > MAX_EST_MS) return null;
    return Math.max(1, Math.floor(100 * Math.exp(crashRate() * t)) / 100);
  }
  // Growth speed: the middle of the last 20 real rounds, a little lower so the display trails, never leads.
  function crashRate() {
    const r = CR.rates.filter((x) => x > 0 && isFinite(x));
    if (r.length < 3) return 0.00005;
    const v = r.slice().sort((a, b) => a - b)[Math.floor(r.length / 2)];
    return v * 0.95;
  }
  // Forget the round state (page opened or back from the background): wait for Stake's next message.
  function crashResetView() {
    CR.phase = 'unknown'; CR.runAt = 0; CR.mult = 1; CR.wsMultAt = 0; CR.openSeen = 0;
    try { if (panel) renderCrash(); } catch (e) { /* panel not built yet */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) crashResetView(); });

  function renderCrash() {
    if (!isCrash() || !panel) return;
    const setup = isSim() ? 'Simulation: watching real rounds, no bets sent to Stake'
      : !crashTpl ? 'Not set up: place one Crash bet by hand on Stake'
      : !crashCashTpl && cfg.cStrat === 'manual' ? 'Bets ready. Cash out once by hand on Stake to set up Cash out'
      : 'Crash ready';
    $('csetup').textContent = setup;
    // No live round status from Stake: assume the round starts ~6 s after the last crash.
    if (CR.phase === 'betting' && CR.endAt > 0 && Date.now() - CR.wsStatusAt > 3000 && Date.now() - CR.endAt > 6000) { CR.phase = 'running'; CR.runAt = CR.endAt + 6000; CR.roundNo++; }
    // Stake usually sends round status but has gone quiet: don't keep counting on an old start.
    if (CR.phase === 'running' && CR.wsStatusAt > 0 && Date.now() - CR.lastMsgAt > 15000) crashResetView();
    const running = CR.phase === 'running';
    const est = crashNow();
    const m = $('cmult');
    m.textContent = CR.phase === 'unknown' || (running && est == null) ? '–' : xMult(running ? est : CR.hist[0] || 1);
    m.style.color = running ? '#1fff20' : CR.phase === 'betting' ? '#ed4163' : '#fff';
    crashCheckAuto();
    crashTryBet();
    const L = CR.live, open = betOpen();
    // Auto cashout passed on the running multiplier: show the win now (confirmed at the crash).
    if (running && L && !L.settled && L.cashout > 0 && est != null && est >= L.cashout) L.autoPassed = true;
    const done = L && !L.settled && (L.cashedAt || L.autoPassed); // out of this round, waiting for the crash to confirm
    const R = CR.lastRes;
    const win = (m, n) => `<span style="color:#1fff20;font-weight:700">Cashed out at ${xMult(m)} · WIN +${idr(n)}</span>`;
    const loss = (n) => `<span style="color:#ed4163;font-weight:700">LOSS ${signed(idr(n), n)}</span>`;
    // A result belongs to its round: shown during it and the countdown after, gone when the next round starts.
    let res = '';
    if (running && L && !L.settled && L.autoPassed) res = win(L.cashout, round2(L.amount * L.cashout - L.amount));
    else if (R && R.round === CR.roundNo && (!running || R.won)) res = R.won ? win(R.mult, R.net) : loss(R.net);
    $('cstat').innerHTML = CR.phase === 'unknown' ? 'Waiting for the next round'
      : running ? (res || (L && L.cashedAt ? `Cashed out at ${xMult(L.cashedAt)}` : L && !L.settled ? `Your bet is live${L.cashout ? ', auto cashout ' + xMult(L.cashout) : ''}` : 'Round running'))
      : `Crashed at ${xMult(CR.hist[0] || 1)}` + (res ? ' · ' + res : '') + (L && !L.settled ? ' · your bet is in for the next round' : !res && open ? ' · taking bets' : '');
    if (R) {
      $('clast').style.display = '';
      $('clastl').textContent = (R.step ? `Step ${R.step} · ` : 'Last bet · ') + (R.won ? `cashed out ${xMult(R.mult)}` : `crashed ${R.point != null ? xMult(R.point) : ''}`);
      $('clastv').textContent = signed(idr(R.net), R.net);
      $('clastv').style.color = R.won ? '#1fff20' : '#ed4163';
    }
    $('cres').innerHTML = chipsHtml(CR.hist, 2);
    const btn = $('cbtn');
    if (done && !CR.want) { btn.className = 'dab-cbtn'; btn.textContent = 'Bet (next round)'; } // cashed out: queue the next one
    else if (L && !L.settled && running && !done) { btn.className = 'dab-cbtn cash'; btn.textContent = est != null ? 'Cash out ' + xMult(est) : 'Cash out'; }
    else if (L && !L.settled && !done) { btn.className = 'dab-cbtn wait'; btn.textContent = 'Bet placed (next round)'; }
    else if (CR.want && cfg.cStrat === 'manual') { btn.className = 'dab-cbtn wait'; btn.textContent = open ? 'Placing bet…' : 'Waiting for next round (tap to cancel)'; }
    else { btn.className = 'dab-cbtn'; btn.textContent = open ? 'Bet' : 'Bet (next round)'; }
    const amt = Number(cfg.cAmount) || 0, auto = Number(cfg.cAuto) || 0;
    $('cwin').textContent = auto > 1 ? '+' + idr(round2(amt * (auto - 1))) : 'cash out by hand';
    const a = state.cAcund;
    $('csteps').innerHTML = X_ACUND.map((st, i) => `<div class="${i === a.step && state.running ? 'now' : ''}">${xMult(st.x)} · ${num(st.factor, 1)}×</div>`).join('');
    $('cnext').textContent = state.running ? crashAcundText() : '–';
  }
  setInterval(() => { if (cfg.game === 'crash' && panel) renderCrash(); }, 200);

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

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }

  // Keep-alive: a looping, almost silent sound. Browsers usually don't freeze a tab that plays audio.
  let keepAliveEl = null;
  function quietWavUrl() {
    const rate = 4000, n = rate * 30; // 30 seconds: browsers only treat sounds over ~5 s as media playback
    const buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
    const w = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    // 25 Hz hum: real signal (so Android counts it as playback) that phone speakers can't reproduce.
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(600 * Math.sin(2 * Math.PI * 25 * i / rate)), true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
  }
  let keepAliveWanted = false, keepAliveLogAt = 0, artKey = '';
  function keepAliveAudio(on) {
    try {
      keepAliveWanted = !!(on && cfg.keepAlive === 'on');
      if (keepAliveWanted) {
        if (!keepAliveEl) {
          keepAliveEl = new Audio(quietWavUrl()); keepAliveEl.loop = true; keepAliveEl.volume = 0.05;
          // Interrupted (another app's sound, a call, the system): start it again.
          keepAliveEl.addEventListener('pause', () => { if (keepAliveWanted && state.running) setTimeout(() => restartKeepAlive('paused'), 500); });
          if ('mediaSession' in navigator) {
            const ms = navigator.mediaSession;
            const stopFromNotif = () => { if (state.running) { log('Stop tapped in the notification', 'info'); $('btn').click(); } };
            try { ms.setActionHandler('pause', stopFromNotif); } catch (e) { /* ignore */ }
            try { ms.setActionHandler('stop', stopFromNotif); } catch (e) { /* ignore */ }
            try { ms.setActionHandler('play', () => restartKeepAlive('')); } catch (e) { /* ignore */ }
          }
        }
        keepAliveEl.play()
          .then(() => log('Keep-alive: sound playing, media notification requested', 'info'))
          .catch((e) => log(`Keep-alive: the browser refused to play the sound (${(e && e.name) || e}). Tap START again`, 'warn'));
        updateMediaInfo(true);
      } else {
        if (keepAliveEl) { // drop the sound completely, so Android removes the media card
          const el = keepAliveEl; keepAliveEl = null;
          el.pause(); el.removeAttribute('src'); try { el.load(); } catch (e) { /* ignore */ }
        }
        if ('mediaSession' in navigator) {
          const ms = navigator.mediaSession;
          ms.metadata = null; ms.playbackState = 'none';
          for (const a of ['pause', 'stop', 'play']) { try { ms.setActionHandler(a, null); } catch (e) { /* ignore */ } }
        }
        artKey = '';
      }
    } catch (e) { /* not supported */ }
  }
  function restartKeepAlive(why) {
    if (!keepAliveWanted || !state.running || !keepAliveEl || !keepAliveEl.paused) return;
    keepAliveEl.play().catch(() => {});
    if (why && Date.now() - keepAliveLogAt > 60000) { keepAliveLogAt = Date.now(); log(`Keep-alive sound was ${why}, restarted`, 'warn'); }
  }
  // Media notification: "Originals Elevated running", game + strategy, OE picture with a green/red border.
  const ART_BASE = 'https://raw.githubusercontent.com/Acund-git/originals-elevated/main/assets/';
  function mediaArt(color) {
    const c = document.createElement('canvas'); c.width = c.height = 96;
    const g = c.getContext('2d');
    g.fillStyle = '#1a2c38'; g.fillRect(0, 0, 96, 96);
    g.strokeStyle = color; g.lineWidth = 10; g.strokeRect(5, 5, 86, 86);
    g.fillStyle = '#ffffff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('OE', 48, 50);
    return c.toDataURL('image/png');
  }
  function updateMediaInfo(force) {
    if (!keepAliveWanted || !('mediaSession' in navigator)) return;
    const color = sess.profit > 0 ? '#1fff20' : sess.profit < 0 ? '#ed4163' : '#2f4553';
    const artName = sess.profit > 0 ? 'green' : sess.profit < 0 ? 'red' : 'grey';
    const what = stratLabel().startsWith(gameName(cfg.game)) ? stratLabel() : `${gameName(cfg.game)} ${stratLabel()}`;
    const p = Math.round(sess.profit);
    const sub = `${what} · ${p > 0 ? '+' : p < 0 ? '−' : ''}${num(Math.abs(p), 0)}`; // session profit, no "Rp"
    const key = color + sub;
    if (!force && key === artKey) return;
    artKey = key;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: 'Originals Elevated running', artist: sub,
        // Kiwi/Chrome only load pictures from a web address: the 3 OE pictures live in the GitHub repo.
        artwork: [{ src: `${ART_BASE}oe-${artName}.png`, sizes: '512x512', type: 'image/png' },
          { src: mediaArt(color), sizes: '96x96', type: 'image/png' }] });
      navigator.mediaSession.playbackState = 'playing';
    } catch (e) { /* not supported */ }
  }
  setInterval(() => { restartKeepAlive('stopped'); updateMediaInfo(false); }, 5000);

  // Keep the phone screen on while a run is going (if the browser supports it).
  let wakeLock = null;
  async function keepAwake(on) {
    try {
      if (on) {
        if (!wakeLock && 'wakeLock' in navigator) {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; });
        }
      } else if (wakeLock) {
        const w = wakeLock; wakeLock = null; await w.release();
      }
    } catch (e) { /* not supported or not allowed: ignore */ }
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state.running) keepAwake(true); });

  /* ------------------------------------------------------------------ *
   * 4. STAKE & COINGECKO: RATE, BALANCE, SEED, DICE
   * ------------------------------------------------------------------ */

  // Crypto wallets only: IDR price of 1 coin, from CoinGecko.
  async function refreshRate() {
    if (isIdr()) { updateConversions(); return; }
    try {
      const id = COINGECKO_IDS[cfg.currency];
      const j = await gmGetJson(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=idr`);
      const r = j && j[id] && j[id].idr;
      if (!(r > 0)) throw new Error('no rate');
      state.rate = r;
    } catch (e) {
      log(`Couldn't load the ${walletName()} rate from CoinGecko`, 'err');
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
      resetHeat(); // new seed: start the heatmap again (and pre-heat if needed)
    } catch (e) {
      log('Seed change failed: ' + e.message, 'err');
    }
    state.seedBusy = false;
    state.seedPending = false;
    state.seedAuto = false;
    state.seedWaitLogged = false;
    renderSeedButton();
  }

  async function diceRoll(walletAmount, bet) {
    const data = await betGql({
      query: DICE_MUTATION,
      variables: {
        amount: walletAmount, target: bet.target, condition: bet.cond,
        currency: cfg.currency, identifier: rid(),
      },
    });
    const d = data && data.diceRoll;
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    return d;
  }

  // One Mines game: play the chosen tiles and cash out (or hit a bomb).
  async function minesCall(query, variables, key) {
    const data = await betGql({ query, variables });
    return data && data[key];
  }

  async function placeMines(bet) {
    const wallet = isSim() ? 0 : toWallet(bet.amount, state.rateRun);
    if (!isSim() && bet.amount > 0 && wallet <= 0) throw new Error('Bet too small after conversion');
    const vars = { amount: wallet, currency: cfg.currency, minesCount: bet.mines, fields: bet.fields, identifier: rid() };
    let g;
    try {
      g = await minesCall(MINES_BET, vars, 'minesBet');
    } catch (e) {
      if (!/active|existing|already|progress/i.test(e.message)) throw e;
      try { await minesCall(MINES_CASHOUT, { identifier: rid() }, 'minesCashout'); } catch (e2) { /* nothing to finish */ }
      g = await minesCall(MINES_BET, vars, 'minesBet');
    }
    // If Stake left the game open, reveal the tiles one by one, then cash out.
    if (g && g.active) {
      for (const f of bet.fields) {
        g = await minesCall(MINES_NEXT, { fields: [f] }, 'minesNext');
        if (!g || !g.active) break;
      }
      if (g && g.active) g = await minesCall(MINES_CASHOUT, { identifier: rid() }, 'minesCashout');
    }
    if (!g) throw new Error('Unexpected response');
    const mines = (g.state && Array.isArray(g.state.mines)) ? g.state.mines : [];
    const hits = bet.fields.filter((f) => mines.includes(f));
    const rounds = (g.state && Array.isArray(g.state.rounds)) ? g.state.rounds : [];
    const lastRound = rounds.length ? rounds[rounds.length - 1].field : null;
    const hit = lastRound != null && mines.includes(lastRound) ? lastRound : (hits.length ? hits[0] : null); // the bomb you hit
    const won = mines.length ? hits.length === 0 : g.payoutMultiplier > 0;
    const mult = won ? (g.payoutMultiplier > 0 ? g.payoutMultiplier : bet.mult) : 0;
    return { amount: bet.amount, wallet, payout: round2(bet.amount * mult), mult, won, mines, hits, hit, betId: betIdOf(g) };
  }

  // One bet. Amounts are IDR. Simulation places a REAL 0-value bet (real result)
  // and applies your simulated IDR amount to the simulation balance.
  async function placeLimbo(bet) {
    if (bet.hunt) { // counted the moment it's sent, so parallel bets follow the stages
      state.hunt.placed++;
      state.hunt.spent = round2(state.hunt.spent + bet.amount);
    }
    const wallet = isSim() ? 0 : toWallet(bet.amount, state.rateRun);
    if (!isSim() && bet.amount > 0 && wallet <= 0) throw new Error('Bet too small after conversion');
    const data = await betGql({
      query: LIMBO_MUTATION,
      variables: { amount: wallet, multiplierTarget: bet.target, currency: cfg.currency, identifier: rid() },
    });
    const d = data && data.limboBet;
    if (!d || d.payoutMultiplier == null) throw new Error('Unexpected response');
    const result = d.state && d.state.result != null ? Number(d.state.result) : null;
    const won = result != null ? result >= bet.target : d.payoutMultiplier > 0;
    const mult = won ? (d.payoutMultiplier > 0 ? d.payoutMultiplier : bet.mult) : 0;
    return { amount: bet.amount, wallet, payout: round2(bet.amount * mult), mult, won, result, betId: betIdOf(d) };
  }

  async function placeBet(bet) {
    if (bet.game === 'mines') return placeMines(bet);
    if (bet.game === 'limbo') return placeLimbo(bet);
    const wallet = isSim() ? 0 : toWallet(bet.amount, state.rateRun);
    if (!isSim() && bet.amount > 0 && wallet <= 0) throw new Error('Bet too small after conversion');

    const d = await diceRoll(wallet, bet);
    const result = d.state && d.state.result;
    const won = result != null
      ? (bet.cond === 'above' ? result > bet.target : result < bet.target)
      : d.payoutMultiplier > 0;
    const mult = won ? (d.payoutMultiplier > 0 ? d.payoutMultiplier : bet.mult) : 0;
    return { amount: bet.amount, wallet, payout: round2(bet.amount * mult), mult, won, betId: betIdOf(d) };
  }

  /* ------------------------------------------------------------------ *
   * 5. STRATEGIES
   * ------------------------------------------------------------------ */

  function makeBet(amount, chance, target, cond = cfg.condition) {
    if (target == null) target = round2(targetFromChance(cond, chance));
    return { amount: round2(amount), chance, target, cond, mult: multiplierFor(chance) };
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
      if (a.step >= ACUND_STEPS.length) { a.step = 0; a.base = resetBase; return true; } // full cycle won
    } else {
      a.base = round2(a.base * 2);
      a.step = 0;
    }
    return false;
  }

  // Acund: after 5 losses in a row, switch over ⇄ under (same payouts). Count restarts after a switch.
  function trackFlip(won) {
    if (won) { state.lossRun = 0; return; }
    if (++state.lossRun >= FLIP_AFTER) {
      state.lossRun = 0;
      cfg.condition = cfg.condition === 'above' ? 'below' : 'above';
      cfg.target = round4(100 - cfg.target); // keep the custom win chance the same
      saveCfg();
      $('condition').value = cfg.condition;
      $('target').value = cfg.target;
      log(`${FLIP_AFTER} losses in a row: switched to ${cfg.condition}`, 'warn');
    }
  }

  // Mines: which tiles to play this game.
  const heatRank = () => clamp(Math.floor(cfg.mRank) || 1, 1, 5);
  // Heatmap: n tiles, starting at the given rank (1 = longest without a bomb). Ties at random.
  function heatPicks(n, rank) {
    const order = heat.since.map((c, i) => [c, Math.random(), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    const from = clamp(rank - 1, 0, TILES - n);
    return order.slice(from, from + n).map((x) => x[2]).sort((a, b) => a - b);
  }
  const s30Tiles = () => clamp(Math.floor(cfg.s30Tiles) || 1, 1, TILES - minesN());
  function minesPicks() {
    const maxK = TILES - minesN();
    if (cfg.mStrat === 's30') return heatPicks(s30Tiles(), heatRank());
    if (cfg.mPick === 'heatmap') return heatPicks(clamp(Math.floor(cfg.mHeatN) || 1, 1, maxK), heatRank());
    return cfg.mSelected.filter((i) => i >= 0 && i < TILES).slice(0, maxK);
  }

  const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

  // Mines Ladder: a new ladder plays every tile except as many random tiles as there are mines.
  // `skip` = tiles with bombs in the last game (left out); without that data, leave out random tiles.
  function ladderTiles(skip) {
    const all = shuffle([...Array(TILES).keys()]); // random order: the first bomb in this order is the one "hit"
    return Array.isArray(skip) && skip.length === minesN() ? all.filter((t) => !skip.includes(t)) : all.slice(minesN());
  }
  function newLadder(skip) { state.spam.tiles = ladderTiles(skip); }
  // Bet for the next ladder step: enough to win back what the ladder spent, plus the target.
  function ladderAmount(tiles, spent, target) {
    const mult = minesMult(minesN(), tiles.length);
    return Math.max(MIN_BET, Math.ceil((target + spent) / (mult - 1)));
  }
  // Acund Wager mode: the panel shows the Mines grid while recovering with Mines Ladder.
  const recView = () => !isMines() && isWager() && state.wager.recovering;

  // Heatmap: tiles sharing the highest "games since last bomb".
  function topGroup() {
    const max = Math.max(...heat.since);
    return { max, tiles: heat.since.map((c, i) => (c === max ? i : -1)).filter((i) => i >= 0) };
  }

  function minesBet(amount, fields, extra) {
    const m = minesN();
    return Object.assign({ game: 'mines', gen: state.heatGen, amount, fields, mines: m,
      mult: fields.length ? minesMult(m, fields.length) : 0, cond: `${m} mines`, target: fields.map((f) => f + 1).join(' ') }, extra || {});
  }

  const limboBase = () => minBet(cfg.lBaseBet); // a base under Rp 2 starts at Rp 2 (doubling from there)
  function limboBet(amount, target, extra) {
    target = clamp(round2(target), 1.01, 1000000);
    return Object.assign({ game: 'limbo', amount: round2(Math.max(0, amount)), target, mult: target, chance: 99 / target, cond: 'limbo' }, extra || {});
  }
  // Payout hunt: bet number i (0-based) → its stage and amount.
  function huntStage(i) {
    const pre = Math.max(0, Math.floor(cfg.hPre) || 0), per = Math.max(1, Math.floor(cfg.hStage) || 1);
    if (i < pre) return { amount: 0, stage: 0, inStage: i, len: pre };
    const j = i - pre, k = Math.floor(j / per);
    // Stages 1–4 rise to the target bet, after that the target bet. Never less than break-even,
    // so a hit anywhere pays back the whole hunt.
    const fixed = minBet(Math.round(k < 4 ? cfg.hBet * (k + 1) / 4 : cfg.hBet));
    const even = huntBreakEven();
    return { amount: Math.max(fixed, even), stage: k + 1, inStage: j % per, len: per, be: k >= 4 || even > fixed };
  }
  function huntBreakEven() {
    return minBet(Math.ceil(state.hunt.spent / Math.max(0.01, cfg.hTarget - 1)));
  }
  function limboPlan() {
    if (cfg.lStrat === 'hunt') {
      const h = huntStage(state.hunt.placed);
      return limboBet(h.amount, cfg.hTarget, { hunt: true, stage: h.stage });
    }
    if (cfg.lStrat === 'acund') {
      const a = state.lAcund, st = X_ACUND[a.step];
      return limboBet(a.base * st.factor, st.x, { step: a.step + 1, base: a.base });
    }
    return limboBet(state.lBet, cfg.lTarget);
  }

  // Every planned bet respects Stake's minimum (shown in the panel the same way).
  function planNext() {
    const b = planNextRaw();
    if (b && b.amount > 0 && b.amount < MIN_BET) b.amount = MIN_BET;
    return b;
  }
  function planNextRaw() {
    if (isLimbo()) return limboPlan();
    if (isMines()) {
      if (cfg.mStrat === 'spam') {
        const sp = state.spam;
        if (!sp.tiles.length) newLadder();
        return minesBet(ladderAmount(sp.tiles, sp.spent, cfg.mTarget), sp.tiles, { ladder: sp.tiles.length, spent: sp.spent });
      }
      if (cfg.mStrat === 'm148') {
        const m = state.m148, st = M148_STEPS[m.step];
        return minesBet(round2(m.base * st.factor), m.picks, { step: m.step + 1, base: m.base, waiting: !m.picks.length, wantTiles: st.tiles });
      }
      if (cfg.mStrat === 'live') return minesBet(round2(cfg.mBaseBet), cfg.mLive.slice(), { waiting: !cfg.mLive.length, live: true });
      if (cfg.mStrat === 's30') { const c = state.s30 || (state.s30 = newS30(1)); return minesBet(round2(c.bet), previewPicks(), { s30: true }); }
      if (!state.lastPicks.length) state.lastPicks = cfg.mPick === 'heatmap' ? previewPicks() : minesPicks();
      return minesBet(round2(cfg.mStrat === 'stake' ? state.mstake.bet : state.mBet), state.lastPicks);
    }
    if (isWager()) {
      const w = state.wager;
      if (w.recovering) { // recovery = Mines Ladder with the recovery target
        const L = w.ladder;
        if (!L.tiles.length) L.tiles = ladderTiles();
        return minesBet(ladderAmount(L.tiles, L.spent, cfg.recoveryTarget), L.tiles, { ladder: L.tiles.length, spent: L.spent, phase: 'recovery' });
      }
      return Object.assign(makeBet(cfg.wagerBet, WAGER_CHANCE), { phase: 'wager' });
    }
    if (isAcund()) return acundBet(state.acund);
    if (isStake()) { const s = state.stake; return makeBet(s.bet, s.chance, null, s.cond); }
    return makeBet(state.customBet, cfg.chance, cfg.target);
  }

  // Acund Wager mode recovery: one Mines Ladder game finished.
  function recoveryAfter(r, bet) {
    const w = state.wager, L = w.ladder;
    updateHeat(r, bet);
    const lastBombs = r.mines.length === bet.mines ? r.mines.slice() : null;
    let fresh = false, ended = false;
    if (r.won) {
      const ladderNet = round2(r.payout - r.amount - L.spent);
      w.loss = round2(w.loss - ladderNet);
      w.gain = round2(w.gain + ladderNet);
      L.spent = 0; fresh = true;
      if (w.bonus) {
        log(`Recovered +1 ladder (recovery ${signed(idr(w.gain), w.gain)}), back to wager mode`, 'info');
        ended = true;
      } else if (w.loss <= 0) {
        w.bonus = true;
        log('Loss recovered: playing +1 ladder', 'info');
      }
    } else {
      L.spent = round2(L.spent + r.amount);
      L.tiles = r.mines.length ? L.tiles.filter((t) => !r.mines.includes(t)) : L.tiles.filter((t) => t !== r.hit);
      if (!L.tiles.length) {
        log(`Recovery ladder lost ${idr(L.spent)}: loss accepted, back to wager mode`, 'warn');
        L.spent = 0; fresh = true; ended = true;
      }
    }
    if (!fresh) { renderGrid(r.won ? [] : r.hits, bet.fields); return; }
    renderGrid(r.won ? [] : r.hits, bet.fields);
    if (state.stopAfterLadder) stop('ladder finished');
    else if (state.resetAfterLadder) { state.resetAfterLadder = false; setTimeout(doReset, 0); }
    if (ended) {
      Object.assign(w, { recovering: false, bonus: false, loss: 0, gain: 0, ladder: { tiles: [], spent: 0 } });
      updateVisibility();
      ensureWorkers(); // back to Max speed
      return;
    }
    resetHeat();
    L.tiles = ladderTiles(lastBombs);
    renderGrid();
  }

  function limboAfter(r, bet) {
    if (r.result != null) { state.lRes.unshift(r.result); if (state.lRes.length > 12) state.lRes.length = 12; }
    if (bet.hunt) {
      const h = state.hunt;
      if (r.result != null) h.best = Math.max(h.best, r.result);
      if (!h.hit && r.result != null && r.result >= cfg.hTarget) {
        h.hit = true;
        const what = `${xMult(r.result)} with ${idr(r.amount)} (hunt bet ${num(h.placed, 0)}, spent ${idr(h.spent)})`;
        if (cfg.hNoStop === 'on') { // keep hunting: start over from the pre-roll
          state.hunt = { placed: 0, spent: 0, best: 0, hit: false, hits: (h.hits || 0) + 1 };
          setTimeout(ensureWorkers, 0); // back to Max speed for the pre-roll
        } else stop(`payout hunt hit ${what}`);
      }
      return;
    }
    if (bet.step) { acundAdvance(state.lAcund, r.won, limboBase()); return; }
    const mode = r.won ? cfg.lOnWin : cfg.lOnLoss;
    const pct = r.won ? cfg.lOnWinPct : cfg.lOnLossPct;
    state.lBet = mode === 'increase' ? round2(state.lBet * (1 + pct / 100)) : limboBase();
  }

  // 30 streak challenge: every win → next bet = bet × multiplier. One loss → recovery bet that wins back
  // the loss plus what that round would have won; if it wins, carry on as if the lost round had won
  // (the streak keeps counting). Two losses in a row → a new challenge from the base bet.
  function newS30(no) { return { no, bet: cfg.mBaseBet, streak: 0, lost: false, lostBet: 0, net: 0 }; }
  const s30Target = () => Math.max(1, Math.floor(cfg.s30Target) || 30);
  function s30After(r, bet) {
    const c = state.s30, m = bet.mult;
    c.net = round2(c.net + (r.won ? r.payout - r.amount : -r.amount));
    if (r.won) {
      c.bet = round2((c.lost ? c.lostBet : bet.amount) * m);
      c.lost = false; c.lostBet = 0;
      c.streak++;
      if (c.streak >= s30Target()) stop(`30 streak challenge done: ${c.streak} wins (challenge #${c.no}, ${signed(idr(c.net), c.net)})`);
    } else if (c.lost) {
      log(`Challenge #${c.no} ended: 2 losses in a row at streak ${c.streak} (${signed(idr(c.net), c.net)}). New challenge from ${idr(cfg.mBaseBet)}`, 'warn');
      state.s30 = newS30(c.no + 1);
    } else {
      c.lost = true; c.lostBet = bet.amount;
      c.bet = m > 1 ? round2(bet.amount * m / (m - 1)) : bet.amount;
    }
  }

  function afterResult(r, bet) {
    if (bet.game === 'limbo') return limboAfter(r, bet);
    if (bet.phase === 'recovery') return recoveryAfter(r, bet);
    if (bet.game === 'mines') {
      updateHeat(r, bet);
      state.lastPicks = []; // re-pick next game (heatmap may have changed)
      if (cfg.mStrat === 'spam') {
        const sp = state.spam;
        const lastBombs = r.mines.length === bet.mines ? r.mines.slice() : null;
        let fresh = false;
        if (r.won) { sp.spent = 0; fresh = true; }
        else {
          sp.spent = round2(sp.spent + r.amount);
          // remove every one of your tiles that had a bomb (Stake shows them all when the game ends)
          sp.tiles = r.mines.length ? sp.tiles.filter((t) => !r.mines.includes(t)) : sp.tiles.filter((t) => t !== r.hit);
          if (!sp.tiles.length) { log(`Ladder used up: wrote off ${idr(sp.spent)}`, 'warn'); sp.spent = 0; fresh = true; }
        }
        if (fresh) { // new ladder: heatmap back to 0, leave out the last game's bomb tiles
          renderGrid(r.won ? [] : r.hits, bet.fields);
          if (state.stopAfterLadder) stop('ladder finished'); // stops before the next ladder's first bet (and resets if asked)
          else if (state.resetAfterLadder) { state.resetAfterLadder = false; setTimeout(doReset, 0); }
          resetHeat();
          newLadder(lastBombs);
          renderGrid();
          return;
        }
      } else if (cfg.mStrat === 'm148') {
        acundAdvance(state.m148, r.won, cfg.mBaseBet); // win → next step; loss → base doubles, back to step 1
        renderGrid(r.won ? [] : [r.hit], bet.fields);
        resetHeat(); // after every real bet: start the heatmap again
        return;
      } else if (cfg.mStrat === 'live') {
        if (!r.won) { // bombed tiles leave your selection; pick new ones yourself
          const before = cfg.mLive.length;
          cfg.mLive = cfg.mLive.filter((t) => !r.mines.includes(t) && t !== r.hit);
          if (cfg.mLive.length < before) { saveCfg(); log(`Bombed tile removed: ${cfg.mLive.length} tiles left`, 'warn'); }
        }
      } else if (cfg.mStrat === 's30') {
        s30After(r, bet);
      } else if (cfg.mStrat === 'stake') {
        stakeAfter(r, state.mstake, cfg.mStakeRules, true);
      } else {
        const mode = r.won ? cfg.mOnWin : cfg.mOnLoss;
        const pct = r.won ? cfg.mOnWinPct : cfg.mOnLossPct;
        state.mBet = mode === 'increase' ? round2(state.mBet * (1 + pct / 100)) : cfg.mBaseBet;
      }
      renderGrid(r.won ? [] : r.hits, bet.fields);
      return;
    }
    if (isWager()) {
      const w = state.wager;
      const net = round2(r.payout - r.amount);
      if (bet.phase === 'wager') {
        w.loss = round2(Math.max(0, w.loss - net));
        if (!w.recovering && w.loss > cfg.wagerLimit) {
          w.recovering = true; w.bonus = false; w.gain = 0;
          resetHeat();
          w.ladder = { tiles: ladderTiles(), spent: 0 };
          log(`Entering recovery with Mines Ladder (lost ${idr(w.loss)}, ${minesN()} mines, target ${idr(cfg.recoveryTarget)} per ladder)`, 'warn');
          updateVisibility();
          renderGrid();
        }
      }
      return;
    }
    if (isAcund()) { acundAdvance(state.acund, r.won, cfg.baseBet); trackFlip(r.won); return; }
    if (isStake()) { stakeAfter(r, state.stake, cfg.stakeRules, false); return; }
    if (workerCount() > 1) return; // fixed bet at Max speed
    const mode = r.won ? cfg.onWin : cfg.onLoss;
    const pct = r.won ? cfg.onWinPct : cfg.onLossPct;
    state.customBet = mode === 'increase' ? round2(state.customBet * (1 + pct / 100)) : cfg.baseBet;
  }

  // ---- Stake Original Strategy engine ----

  function newStakeState() {
    return { bet: cfg.baseBet, chance: cfg.chance, cond: cfg.condition, bets: 0, wins: 0, losses: 0, winStreak: 0, loseStreak: 0 };
  }
  const newMStake = () => ({ bet: cfg.mBaseBet, bets: 0, wins: 0, losses: 0, winStreak: 0, loseStreak: 0 });

  function ruleFires(rule, won, s) {
    const amt = Number(rule.amt) || 0, p = state.profit;
    switch (rule.on) {
      case 'profitGt': return p > amt;
      case 'profitGte': return p >= amt;
      case 'profitLt': return p < amt;
      case 'profitLte': return p <= amt;
    }
    if (rule.of === 'wins' && !won) return false;
    if (rule.of === 'losses' && won) return false;
    const n = Math.max(1, Math.floor(Number(rule.n) || 1));
    const total = rule.of === 'wins' ? s.wins : rule.of === 'losses' ? s.losses : s.bets;
    const streak = rule.of === 'wins' ? s.winStreak : rule.of === 'losses' ? s.loseStreak : s.bets;
    switch (rule.on) {
      case 'every': return total % n === 0;
      case 'everyStreak': return streak % n === 0;
      case 'firstStreak': return streak === n;
      case 'streakGt': return streak > n;
      case 'streakLt': return streak < n;
    }
    return false;
  }

  function applyAction(rule, s, mines) {
    const v = Number(rule.val) || 0;
    if (mines && DICE_ONLY_ACTIONS.includes(rule.act)) return; // no win chance / direction in Mines
    switch (rule.act) {
      case 'incBetPct': s.bet *= 1 + v / 100; break;
      case 'decBetPct': s.bet *= 1 - v / 100; break;
      case 'addBet': s.bet += v; break;
      case 'subBet': s.bet -= v; break;
      case 'setBet': s.bet = v; break;
      case 'incChancePct': s.chance *= 1 + v / 100; break;
      case 'decChancePct': s.chance *= 1 - v / 100; break;
      case 'addChance': s.chance += v; break;
      case 'subChance': s.chance -= v; break;
      case 'setChance': s.chance = v; break;
      case 'switch': s.cond = s.cond === 'above' ? 'below' : 'above'; break;
      case 'resetBet': s.bet = mines ? cfg.mBaseBet : cfg.baseBet; break;
      case 'resetChance': s.chance = cfg.chance; break;
      case 'stop': stop('strategy rule: stop autobet'); break;
    }
    s.bet = Math.max(0, round2(s.bet));
    if (!mines) s.chance = clamp(round4(s.chance), 0.01, 99);
  }

  function stakeAfter(r, s, rules, mines) {
    s.bets++;
    if (r.won) { s.wins++; s.winStreak++; s.loseStreak = 0; } else { s.losses++; s.loseStreak++; s.winStreak = 0; }
    for (const rule of rules) { // top to bottom, every rule that matches
      if (ruleFires(rule, r.won, s)) applyAction(rule, s, mines);
    }
  }

  function restartProgression() {
    state.customBet = cfg.baseBet;
    state.mBet = cfg.mBaseBet;
    state.lastPicks = [];
    state.acund = { step: 0, base: cfg.baseBet };
    state.wager = { recovering: false, loss: 0, bonus: false, gain: 0, ladder: { tiles: [], spent: 0 } };
    state.stake = newStakeState();
    state.mstake = newMStake();
    state.spam = { tiles: [], spent: 0 };
    state.m148 = { step: 0, base: cfg.mBaseBet, picks: [], shown: [] };
    state.s30 = newS30(1);
    state.lossRun = 0;
    state.lBet = limboBase();
    state.lAcund = { step: 0, base: limboBase() };
    state.hunt = { placed: 0, spent: 0, best: 0, hit: false };
    state.cAcund = { step: 0, base: cfg.cBaseBet };
  }

  const canMax = () => cfg.strategy === 'custom' && cfg.onWin === 'reset' && cfg.onLoss === 'reset';
  function workerCount() {
    if (isCrash()) return 0; // Crash follows the rounds, no bet loop
    if (isLimbo()) {
      // Payout hunt: Max speed, but one bet at a time once bets are break-even sized,
      // so no bet is left in flight when a hit lands.
      if (cfg.lStrat === 'hunt') return huntStage(state.hunt.placed).be ? 1 : MAX_PARALLEL;
      if (cfg.lStrat === 'acund') return 1;
      return cfg.speed === 'max' && cfg.lOnWin === 'reset' && cfg.lOnLoss === 'reset' ? MAX_PARALLEL : 1;
    }
    if (isMines()) return 1; // one Mines game at a time
    if (isWager()) return state.wager.recovering ? 1 : MAX_PARALLEL; // wager: always Max, recovery ladder: one game at a time
    return cfg.speed === 'max' && canMax() ? MAX_PARALLEL : 1;
  }

  /* ------------------------------------------------------------------ *
   * 6. MAIN LOOP
   * ------------------------------------------------------------------ */

  function validate() {
    if (isLimbo()) {
      if (cfg.lStrat === 'hunt') {
        if (!(cfg.hTarget >= 1.01)) return 'Target payout must be at least 1.01x';
        if (!(cfg.hBet > 0)) return 'Set a target bet';
        if (!(cfg.hStage >= 1)) return 'Bets per stage must be at least 1';
        if (cfg.hPre < 0) return 'Pre-roll cannot be negative';
        return '';
      }
      if (cfg.lBaseBet < 0) return 'Base bet cannot be negative';
      if (cfg.lStrat === 'custom' && !(cfg.lTarget >= 1.01 && cfg.lTarget <= 1000000)) return 'Target payout must be 1.01x–1.000.000x';
      if (isSim() && !state.running && cfg.lBaseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
      return '';
    }
    if (isCrash()) {
      if (cfg.cStrat !== 'acund') return 'Manual: use the Bet button';
      if (cfg.cBaseBet < 0) return 'Base bet cannot be negative';
      if (!isSim() && !crashTpl) return 'Place one Crash bet by hand on Stake first, so the script can learn it';
      return '';
    }
    if (isMines()) {
      if (cfg.mStrat === 'spam') {
        if (!(cfg.mTarget > 0)) return 'Set a target profit';
        return '';
      }
      if (cfg.mStrat === 'live') {
        if (cfg.mBaseBet < 0) return 'Base bet cannot be negative';
        if (isSim() && !state.running && cfg.mBaseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
        return '';
      }
      if (cfg.mStrat === 's30') {
        if (cfg.mBaseBet < 0) return 'Base bet cannot be negative';
        if (!(cfg.s30Tiles >= 1 && cfg.s30Tiles <= TILES - minesN())) return `Tiles to open: 1–${TILES - minesN()}`;
        if (!(cfg.s30Target >= 1)) return 'Target streak must be at least 1';
        if (isSim() && !state.running && cfg.mBaseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
        return '';
      }
      if (usesPick() && !minesPicks().length) return 'Choose at least one tile';
      if (cfg.mStrat === 'stake' && !cfg.mStakeRules.length) return 'Add at least one rule';
      if (cfg.mBaseBet < 0) return 'Base bet cannot be negative';
      if (isSim() && !state.running && cfg.mBaseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
      return '';
    }
    if (cfg.baseBet < 0) return 'Base bet cannot be negative';
    if (isWager()) {
      if (cfg.wagerBet < 0) return 'Bets cannot be negative';
      if (!(cfg.recoveryTarget > 0)) return 'Set "Recovery ladder target"';
      if (!(cfg.wagerLimit > 0)) return 'Set "Recovery after loss above"';
      if (isSim() && !state.running && cfg.wagerBet > cfg.simBalance) return 'Wager bet is bigger than simulation balance';
      return '';
    }
    if (!isAcund() && !(cfg.chance >= 0.0001 && cfg.chance <= 100))
      return 'Win chance must be 0.0001–100% (check target)';
    if (isStake() && !cfg.stakeRules.length) return 'Add at least one rule';
    if (isSim() && !state.running && cfg.baseBet > cfg.simBalance) return 'Base bet is bigger than simulation balance';
    return '';
  }

  function stop(reason) {
    const wasRunning = state.running;
    state.running = false;
    state.stopAfterLadder = false;
    if (state.resetAfterLadder) { state.resetAfterLadder = false; setTimeout(doReset, 0); }
    if (wasRunning) {
      keepAwake(false);
      keepAliveAudio(false);
      if (reason) log('Stopped: ' + reason, 'warn');
      if (isCrash()) { // Crash has no bet loop to finish the run
        if (CR.want && CR.want.extra && CR.want.extra.step) CR.want = null; // Acund's next bet is dropped
        if (isSim()) cfg.simBalance = state.simBalance;
        saveCfg(); saveSess(); saveExports(true);
        try { writeForm(); } catch (e) { /* ignore */ }
      }
    }
    render();
  }

  function record(r, bet) {
    const net = round2(r.payout - r.amount);
    state.bets++;
    state.profit = round2(state.profit + net);
    state.runPeak = Math.max(state.runPeak, state.profit);
    state.streak = r.won ? (state.streak > 0 ? state.streak + 1 : 1) : (state.streak < 0 ? state.streak - 1 : -1);

    if (r.amount > maxBetAll) { maxBetAll = r.amount; GM_setValue('maxBetAll', maxBetAll); }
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

    exportRows.push([sess.bets, new Date().toISOString(), cfg.mode, bet.phase === 'recovery' ? 'Acund Wager recovery (Mines Ladder)' : stratLabel(), bet.cond, bet.target,
      r.amount, r.mult, net, sess.profit, r.betId || '', r.mines ? r.mines.map((m) => m + 1).join(' ') : r.result != null ? r.result : '', gameName(bet.game || cfg.game)]);
    if (exportRows.length > EXPORT_LIMIT) exportRows.splice(0, exportRows.length - EXPORT_LIMIT);
    expDirty = true; saveExports(false);

    // Max roll number counts down in its box (keeps the remaining count after the run).
    if (state.limited && cfg.maxBets > 0) {
      cfg.maxBets = Math.max(0, cfg.maxBets - 1);
      $('maxBets').value = cfg.maxBets;
      if (cfg.maxBets === 0 || sessDirty === 0) saveCfg();
    }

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
        if (state.limited && cfg.maxBets - state.inflight <= 0) { stop('max roll number reached'); break; }

        // Change seed between bets, once nothing is in flight.
        const spamMidLadder = (isMines() && cfg.mStrat === 'spam' && state.spam.spent > 0) || (recView() && state.wager.ladder.spent > 0); // ladder still going
        if (state.seedPending && spamMidLadder) {
          if (!state.seedWaitLogged) { log('Seed change waiting for the ladder to finish', 'info'); state.seedWaitLogged = true; renderSeedButton(); }
        } else if (state.seedPending) {
          if (state.seedBusy || state.inflight > 0) { await sleep(20); continue; }
          state.seedWaitLogged = false;
          await changeSeed();
          continue;
        }

        // Mines background games at Rp 0 (not counted anywhere else):
        //  - pre-heat: fill the heatmap when you pick tiles by heatmap
        //  - Mines 1.48x: wait until exactly 5 tiles share the highest score, then pick 3 / 2 / 1 of them at random
        if (isMines()) {
          let bg = null;
          if ((usesPick() && cfg.mPick === 'heatmap') || cfg.mStrat === 's30') {
            if (heat.games === 0 && state.preheat === 0) {
              state.preheat = PREHEAT;
              log(`Pre-heat started (${PREHEAT} games at Rp 0)`, 'info');
              render();
            }
            if (state.preheat > 0) bg = { kind: 'preheat', fields: previewPicks() };
          } else if (cfg.mStrat === 'm148' && !state.m148.picks.length) {
            const g = topGroup();
            if (heat.games > 0 && g.tiles.length < M148_TIE) { resetHeat(); continue; } // skipped past 5: start again
            if (heat.games > 0 && g.tiles.length === M148_TIE) {
              state.m148.picks = shuffle(g.tiles).slice(0, M148_STEPS[state.m148.step].tiles).sort((a, b) => a - b);
              state.m148.shown = state.m148.picks.slice();
              renderGrid();
            } else bg = { kind: 'wait', fields: [Math.floor(Math.random() * TILES)] };
          } else if (cfg.mStrat === 'live' && !cfg.mLive.length) {
            bg = { kind: 'wait', fields: [Math.floor(Math.random() * TILES)] }; // no tiles chosen: keep the heatmap going
          }
          if (bg) {
            const pb = minesBet(0, bg.fields);
            let pr = null, perr = '';
            state.inflight++;
            try { pr = await placeBet(pb); } catch (e) { perr = e.message || String(e); }
            state.inflight--;
            if (!pr) {
              const slow = /slow down|too many requests|HTTP 429/i.test(perr);
              if (!slow) log('Error: ' + perr, 'err');
              await sleep(slow ? 1000 : 2000);
              continue;
            }
            if (pb.gen === state.heatGen) {
              updateHeat(pr, pb);
              if (bg.kind === 'preheat' && state.preheat > 0 && --state.preheat === 0) log('Pre-heat done', 'info');
            }
            renderGrid([], bg.kind === 'preheat' ? bg.fields : null);
            render();
            continue;
          }
        }

        const bet = planNext();
        const walletAmt = isSim() ? 0 : toWallet(bet.amount, state.rateRun);

        // Safety checks BEFORE placing the bet. Bets still in flight count as if they all lose.
        if (cfg.maxBet > 0 && bet.amount > cfg.maxBet) { stop('next bet ' + idr(bet.amount) + ' is above max bet'); break; }
        // If this bet (and every bet still in flight) loses, would the run cross a limit?
        const worst = round2(state.profit - (state.inflightAmt || 0) - bet.amount);
        let limitHit = '';
        if (cfg.stopLoss > 0 && worst < -cfg.stopLoss) limitHit = `stop-loss (${signed(idr(-cfg.stopLoss), -cfg.stopLoss)})`;
        else if (cfg.trailingStop > 0 && state.runPeak > 0 && worst <= state.runPeak - cfg.trailingStop) {
          const line = round2(state.runPeak - cfg.trailingStop);
          limitHit = `trailing stop (${signed(idr(line), line)})`;
        }
        if (limitHit) {
          if (state.inflight === 0) { stop(`next bet ${idr(bet.amount)} could cross ${limitHit}`); break; }
          await sleep(20); continue; // wait for the bets in flight first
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
        state.inflightAmt = round2((state.inflightAmt || 0) + bet.amount);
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
        state.inflightAmt = state.inflight ? round2(state.inflightAmt - bet.amount) : 0;

        if (!r) {
          if (isSim()) state.simBalance = round2(state.simBalance + bet.amount); // give the reserve back
          if (/slow down|too many requests|HTTP 429/i.test(errMsg)) { await sleep(1000); continue; } // rate limit: retry quietly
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

        record(r, bet); // always recorded, even if STOP was pressed meanwhile — the bet happened
        afterResult(r, bet);
        state.rollsSinceSeed++;
        if (cfg.autoSeed > 0 && state.rollsSinceSeed >= cfg.autoSeed && !state.seedPending && !state.seedBusy) {
          state.seedPending = true; state.seedAuto = true;
        }
        render();

        if (cfg.stopProfit > 0 && state.profit >= cfg.stopProfit) { stop('profit target reached'); break; }
        if (cfg.trailingStop > 0 && state.runPeak > 0 && state.profit <= state.runPeak - cfg.trailingStop) {
          stop(`trailing stop (peak ${idr(state.runPeak)}, now ${signed(idr(state.profit), state.profit)})`);
          break;
        }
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
      await refreshRate();
      state.rateRun = state.rate;
      if (!isSim() && !(state.rateRun > 0)) return log(`No ${walletName()} rate from CoinGecko yet: try again`, 'err');
    }
    if (!isSim()) await refreshBalance();
    if (!isMines() && cfg.strategy === 'custom' && cfg.speed === 'max' && !canMax()) log('Max speed needs a fixed bet: running at Normal', 'warn');

    Object.assign(state, {
      running: true, inflight: 0, inflightAmt: 0, bets: 0, profit: 0, runPeak: 0, errors: 0, streak: 0,
      simBalance: cfg.simBalance, startedAt: performance.now(), rttSum: 0, rttCount: 0, rollsSinceSeed: 0, preheat: 0,
      limited: cfg.maxBets > 0,
    });
    restartProgression();
    updateVisibility();
    keepAwake(true);

    const what = isLimbo()
      ? (cfg.lStrat === 'hunt' ? `Limbo Payout hunt ${xMult(cfg.hTarget)}, target bet ${idr(cfg.hBet)}, pre-roll ${num(cfg.hPre, 0)}, ${num(cfg.hStage, 0)} per stage`
        : cfg.lStrat === 'acund' ? `Limbo Acund 1.48x, base ${idr(cfg.lBaseBet)}` : `Limbo ${idr(cfg.lBaseBet)} @${xMult(cfg.lTarget)}`)
      : isCrash() ? `Crash Acund 1.48x, base ${idr(cfg.cBaseBet)} (one bet per round)`
      : isMines()
      ? (cfg.mStrat === 'spam' ? `Mines Ladder, ${minesN()} mines, target ${idr(cfg.mTarget)}`
        : cfg.mStrat === 'live' ? `Mines Live-Cooking, ${minesN()} mines, ${idr(cfg.mBaseBet)} per game`
        : cfg.mStrat === 'm148' ? `Mines 1.48x, ${minesN()} mines, base ${idr(cfg.mBaseBet)}`
        : cfg.mStrat === 's30' ? `Mines 30 streak challenge, ${minesN()} mines, ${s30Tiles()} tiles @${xMult(minesMult(minesN(), s30Tiles()))}, base ${idr(cfg.mBaseBet)}, target ${s30Target()}, heatmap rank ${heatRank()}`
        : `Mines ${mStratLabel()}, ${minesN()} mines, ${cfg.mPick === 'heatmap' ? `heatmap ${minesPicks().length} tiles${heatRank() > 1 ? ', rank ' + heatRank() : ''}` : `${minesPicks().length} tiles`}`)
      : isWager() ? `Acund Wager mode (${idr(cfg.wagerBet)} at 99%)`
      : isAcund() ? 'Acund 1.48x'
      : isStake() ? `Stake strategy${cfg.stakeName ? ' "' + cfg.stakeName + '"' : ''} (${cfg.stakeRules.length} rules)`
      : `${cfg.condition} ${num(cfg.target, 4)} (${num(cfg.chance, 4)}%, ${xMult(multiplierFor(cfg.chance))})`;
    log(`Started (${isSim() ? 'simulation' : 'REAL'}): ${what}`, 'info');
    render();
    if (isCrash()) { crashRunStart(); return; } // Crash follows Stake's rounds; stop() finishes up

    const done = new Promise((resolve) => { state.doneResolve = resolve; });
    ensureWorkers();
    await done;

    stop();
    if (isSim()) cfg.simBalance = state.simBalance;
    saveCfg();
    saveSess();
    saveExports(true);
    if (!isSim()) refreshBalance();
    writeForm();
    render();
  }

  /* ------------------------------------------------------------------ *
   * 7. UI PANEL
   * ------------------------------------------------------------------ */

  // [key, label, type, options, show]  show: { mode: 'sim'|'real', strat: 'custom acund wager stake', wallet: 'crypto' }
  const FIELDS = [
    ['mode', 'Mode', 'radio', [['simulation', 'Simulation'], ['real', 'Real']]],
    ['simBalance', 'Set sim balance (IDR)', 'number', null, { mode: 'sim' }],
    ['currency', 'Wallet', 'select', WALLETS],
    ['rateInfo', 'Rate', 'info', null, { wallet: 'crypto' }],
    ['mStrat', 'Strategy', 'select', MINES_STRATS, { game: 'mines' }],
    ['mMines', 'Mines', 'select', Array.from({ length: 24 }, (_, i) => String(i + 1)), { game: 'mines' }],
    ['mTarget', 'Target profit (IDR)', 'number', null, { game: 'mines', mstrat: 'spam' }],
    ['mBaseBet', 'Base bet (IDR)', 'number', null, { game: 'mines', mstrat: 'custom m148 live s30 stake' }],
    ['s30Tiles', 'Tiles to open', 'number', null, { game: 'mines', mstrat: 's30' }],
    ['s30Target', 'Target streak (wins)', 'number', null, { game: 'mines', mstrat: 's30' }],
    ['mLiveMax', 'Max tiles', 'number', null, { game: 'mines', mstrat: 'live' }],
    ['mOnWin', 'On win', 'select', ['reset', 'increase'], { game: 'mines', mstrat: 'custom' }],
    ['mOnWinPct', '↳ increase by %', 'number', null, { game: 'mines', mstrat: 'custom' }],
    ['mOnLoss', 'On loss', 'select', ['reset', 'increase'], { game: 'mines', mstrat: 'custom' }],
    ['mOnLossPct', '↳ increase by %', 'number', null, { game: 'mines', mstrat: 'custom' }],
    ['mPick', 'Tile pick', 'select', [['manual', 'Manual'], ['heatmap', 'Heatmap']], { game: 'mines', mstrat: 'custom stake' }],
    ['mHeatN', 'Heatmap tiles', 'number', null, { game: 'mines', pick: 'heatmap', mstrat: 'custom stake' }],
    ['mRank', 'Heatmap rank (1–5)', 'number', null, { game: 'mines' }],
    ['minesgrid', '', 'minesgrid', null, { game: 'mines' }],
    ['lStrat', 'Strategy', 'select', LIMBO_STRATS, { game: 'limbo' }],
    ['lBaseBet', 'Base bet (IDR)', 'number', null, { game: 'limbo', lstrat: 'custom acund' }],
    ['lTarget', 'Target payout (x)', 'number', null, { game: 'limbo', lstrat: 'custom' }],
    ['lOnWin', 'On win', 'select', ['reset', 'increase'], { game: 'limbo', lstrat: 'custom' }],
    ['lOnWinPct', '↳ increase by %', 'number', null, { game: 'limbo', lstrat: 'custom' }],
    ['lOnLoss', 'On loss', 'select', ['reset', 'increase'], { game: 'limbo', lstrat: 'custom' }],
    ['lOnLossPct', '↳ increase by %', 'number', null, { game: 'limbo', lstrat: 'custom' }],
    ['hTarget', 'Target payout (x)', 'number', null, { game: 'limbo', lstrat: 'hunt' }],
    ['hBet', 'Target bet (IDR)', 'number', null, { game: 'limbo', lstrat: 'hunt' }],
    ['hPre', 'Pre-roll (Rp 0 bets)', 'number', null, { game: 'limbo', lstrat: 'hunt' }],
    ['hStage', 'Bets per stage', 'number', null, { game: 'limbo', lstrat: 'hunt' }],
    ['hRisk', 'Loss if no hit by end of stage 4', 'info', null, { game: 'limbo', lstrat: 'hunt' }],
    ['hNoStop', 'No stop (restart after a hit)', 'select', [['off', 'Off'], ['on', 'On']], { game: 'limbo', lstrat: 'hunt' }],
    ['limbobox', '', 'limbobox', null, { game: 'limbo' }],
    ['cStrat', 'Strategy', 'select', CRASH_STRATS, { game: 'crash' }],
    ['cBaseBet', 'Base bet (IDR)', 'number', null, { game: 'crash', cstrat: 'acund' }],
    ['crashbox', '', 'crashbox', null, { game: 'crash' }],
    ['strategy', 'Strategy', 'select', STRATEGIES, { game: 'dice' }],
    ['baseBet', 'Base bet (IDR)', 'number', null, { game: 'dice', strat: 'custom acund stake' }],
    ['wagerBet', 'Wager bet (IDR)', 'number', null, { game: 'dice', strat: 'wager' }],
    ['wagerLimit', 'Recovery after loss above (IDR)', 'number', null, { game: 'dice', strat: 'wager' }],
    ['recoveryTarget', 'Recovery ladder target (IDR)', 'number', null, { game: 'dice', strat: 'wager' }],
    ['baseCoin', '↳ converted', 'info', null, { wallet: 'crypto' }],
    ['condition', 'Roll', 'select', ['above', 'below'], { game: 'dice' }],
    ['target', 'Target number', 'number', null, { game: 'dice', strat: 'custom stake' }],
    ['chance', 'Win chance %', 'number', null, { game: 'dice', strat: 'custom stake' }],
    ['multiplier', 'Payout', 'info', null, { game: 'dice', strat: 'custom stake' }],
    ['onWin', 'On win', 'select', ['reset', 'increase'], { game: 'dice', strat: 'custom' }],
    ['onWinPct', '↳ increase by %', 'number', null, { game: 'dice', strat: 'custom' }],
    ['onLoss', 'On loss', 'select', ['reset', 'increase'], { game: 'dice', strat: 'custom' }],
    ['onLossPct', '↳ increase by %', 'number', null, { game: 'dice', strat: 'custom' }],
    ['builder', '', 'builder', null, { builder: true }],
    ['stopProfit', 'Stop at profit (IDR, 0 = off)', 'number'],
    ['stopLoss', 'Stop-loss (IDR, 0 = off)', 'number'],
    ['trailingStop', 'Trailing stop (IDR, 0 = off)', 'number'],
    ['maxBet', 'Max single bet (IDR, 0 = off)', 'number'],
    ['maxBets', 'Max roll number (0 = no limit)', 'number'],
    ['speed', 'Speed', 'select', [['normal', 'Normal'], ['max', 'Max (5 at once)']], { game: 'dice', strat: 'custom' }],
    ['autoSeed', 'Auto change seed every (rolls, 0 = off)', 'number', null, { game: 'dice mines limbo' }],
    ['keepAlive', 'Keep alive with screen off (test)', 'select', [['off', 'Off'], ['on', 'On']]],
    ['chatOn', 'Send bet to chat (real mode, every 2–5 min)', 'select', [['on', 'On'], ['off', 'Off']]],
    ['chatInfo', '', 'chatinfo'],
    ['chatPhrases', 'Chat phrases (one per line)', 'textarea'],
  ];
  const INPUTS = FIELDS.filter((f) => !['info', 'builder', 'minesgrid', 'chatinfo', 'limbobox', 'crashbox', 'huntcheck'].includes(f[2]));
  const LOCKED_WHILE_RUNNING = ['mode', 'currency', 'simBalance', 'mMines']; // everything else can change live
  // The builder (Stake Original Strategy) shows for Dice or Mines when that game's strategy is "stake".

  GM_addStyle(`
    #dab-panel{position:fixed;right:10px;bottom:10px;z-index:2147483647;width:min(330px,94vw);
      max-height:85vh;overflow:auto;background:#1a2c38;color:#d5dceb;border:1px solid #2f4553;
      border-radius:10px;font:12px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px #0008}
    #dab-panel *{box-sizing:border-box}
    #dab-panel.min .dab-body{display:none}
    .dab-ta{flex-direction:column;align-items:stretch}
    .dab-ta textarea{width:100%;background:#0f212e;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:4px 6px;font:12px/1.4 system-ui,sans-serif;resize:vertical}
    .dab-chatrow{font-size:11px}
    .dab-row.dab-xbox{display:block}
    .dab-xbox .dab-kv label{flex:none}
    .dab-card{background:#0f212e;border:1px solid #2f4553;border-radius:6px;padding:6px 8px;margin:5px 0}
    .dab-ct{color:#8a9bab;font-size:11px;margin:3px 0}
    .dab-kv{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0;color:#b1bad3}
    .dab-kv span:last-child{color:#fff}
    .dab-steps{display:flex;gap:3px;margin:4px 0}
    .dab-steps div{flex:1;text-align:center;border-radius:3px;padding:2px 0;font-size:10px;background:#2f4553;color:#8a9bab;white-space:nowrap;overflow:hidden}
    .dab-steps div.done{background:#3b4d5c;color:#d5dceb}
    .dab-steps div.now{background:#1475e1;color:#fff}
    .dab-hbar{height:6px;background:#2f4553;border-radius:3px;overflow:hidden;margin:2px 0 4px}
    .dab-hbar i{display:block;height:100%;width:0;background:#1475e1}
    .dab-chips{display:flex;gap:4px;flex-wrap:wrap;margin:2px 0 4px;min-height:18px}
    .dab-chips span{border-radius:4px;padding:1px 6px;font-size:11px;background:#2f4553;color:#d5dceb}
    .dab-chips span.w{background:#1fff20;color:#0f212e}
    .dab-csetup{color:#feca57;font-size:11px;margin:2px 0 4px}
    .dab-hchead{cursor:pointer;margin:0}
    .dab-hcin{width:80px;background:#1a2c38;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:2px 5px;font-size:12px;text-align:right}
    .dab-hcbig{background:#213743;border-radius:6px;padding:6px 8px;margin:5px 0}
    .dab-hcv{color:#feca57;font-size:16px;font-weight:700}
    .dab-hct{width:100%;border-collapse:collapse;font-size:11px;margin-top:4px}
    .dab-hct th{color:#8a9bab;font-weight:400;text-align:right;padding:2px;border-bottom:1px solid #2f4553}
    .dab-hct td{text-align:right;padding:2px;color:#fff}
    .dab-hct th:first-child,.dab-hct td:first-child{text-align:left}
    .dab-hct tr.you td{background:#213743;color:#feca57}
    .dab-cround{background:#0f212e;border:1px solid #2f4553;border-radius:6px;padding:8px;text-align:center;margin:4px 0}
    #dab-cmult{font-size:26px;font-weight:700;color:#fff;line-height:1.15}
    #dab-cstat{color:#8a9bab;font-size:11px}
    .dab-camt{display:flex;gap:3px;align-items:center}
    .dab-camt input,#dab-cauto{width:90px;background:#0f212e;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:3px 5px;font-size:12px}
    .dab-camt button{background:#2f4553;color:#fff;border:0;border-radius:4px;padding:3px 7px;cursor:pointer}
    .dab-cbtn{width:100%;margin:6px 0 2px;padding:9px 0;border:0;border-radius:6px;font-weight:700;font-size:14px;cursor:pointer;background:#1fff20;color:#05080a}
    .dab-cbtn.wait{background:#2f4553;color:#b1bad3}
    .dab-cbtn.cash{background:#feca57;color:#412402}
    .dab-chatrow .dab-info{flex:1;color:#feca57}
    .dab-chatrow button{background:#2f4553;color:#d5dceb;border:0;border-radius:4px;padding:3px 8px;font-size:11px;cursor:pointer}
    #dab-bubble{position:fixed;z-index:2147483647;width:52px;height:52px;border-radius:50%;display:none;
      align-items:center;justify-content:center;background:#1a2c38;color:#fff;border:3px solid #2f4553;
      font:700 15px/1 system-ui,sans-serif;box-shadow:0 4px 14px #0008;touch-action:none;user-select:none;
      -webkit-user-select:none;cursor:grab;--ring:#2f4553}
    #dab-bubble.show{display:flex}
    #dab-bubble.pos{border-color:#1fff20;--ring:#1fff20}
    #dab-bubble.neg{border-color:#ed4163;--ring:#ed4163}
    #dab-bubble.run::after{content:'';position:absolute;inset:-7px;border-radius:50%;border:2px solid var(--ring);animation:dabpulse 1.4s ease-out infinite;pointer-events:none}
    @keyframes dabpulse{0%{transform:scale(.92);opacity:.9}100%{transform:scale(1.22);opacity:0}}
    #dab-head{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;
      background:#213743;border-radius:10px 10px 0 0;cursor:grab;font-weight:600;
      touch-action:none;user-select:none;-webkit-user-select:none}
    #dab-head.dragging{cursor:grabbing}
    .dab-body{padding:8px 10px}
    #dab-balbox{background:#0f212e;border-radius:6px;padding:8px 10px;margin-bottom:8px}
    #dab-balrow{display:flex;justify-content:space-between;align-items:baseline;gap:6px}
    #dab-balrow span:first-child{color:#b1bad3}
    #dab-bal{font-size:16px;font-weight:700;color:#fff;text-align:right}
    #dab-simrow{display:flex;justify-content:flex-end;align-items:center;gap:8px;margin-top:3px}
    #dab-simbal{font-size:11px;color:#54a0ff}
    #dab-topup{height:20px;padding:0 6px;font-size:10px;border:1px solid #54a0ff;background:transparent;
      color:#54a0ff;border-radius:4px;cursor:pointer}
    .dab-row{display:flex;justify-content:space-between;align-items:center;gap:6px;margin:3px 0}
    .dab-row label{flex:1;color:#b1bad3}
    .dab-row input,.dab-row select{width:135px;background:#0f212e;color:#fff;border:1px solid #2f4553;
      border-radius:4px;padding:3px 5px;font-size:12px}
    .dab-row input:disabled,.dab-row select:disabled{opacity:.55}
    .dab-row .dab-info{max-width:190px;text-align:right;color:#fff;font-weight:600}
    .dab-radios{display:flex;gap:4px;width:180px}
    .dab-radios label{flex:1;display:flex;align-items:center;justify-content:center;gap:4px;color:#fff;
      background:#0f212e;border:1px solid #2f4553;border-radius:4px;padding:3px 4px;cursor:pointer}
    .dab-radios input{width:auto;margin:0}
    .dab-radios label.on{border-color:#54a0ff}
    .dab-radios label.on.real{border-color:#ed4163}
    .dab-builder{display:block;background:#132733;border:1px solid #2f4553;border-radius:6px;padding:6px;margin:6px 0}
    .dab-bhead{display:flex;gap:4px;align-items:center;margin:3px 0}
    .dab-bhead span{color:#b1bad3;width:42px}
    .dab-bhead select,.dab-bhead input{flex:1;min-width:0;background:#0f212e;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:3px 5px;font-size:12px}
    .dab-bbtns{display:flex;flex-wrap:wrap;gap:4px;justify-content:flex-end;margin:4px 0 6px}
    .dab-bbtns button,.dab-addrule,.dab-imp button{height:24px;padding:0 8px;border-radius:4px;border:1px solid #2f4553;
      background:#213743;color:#fff;font-size:11px;cursor:pointer}
    .dab-bbtns .save{background:#1fff20;color:#05080a;border-color:#1fff20}
    .dab-bbtns .del{color:#ed4163}
    .dab-rule{background:#0f212e;border:1px solid #2f4553;border-radius:6px;padding:5px 5px 5px 2px;margin:5px 0;display:flex;gap:4px}
    .dab-rule.dragging{opacity:.6;border-color:#54a0ff}
    .dab-grip{width:16px;display:flex;align-items:center;justify-content:center;color:#7a8ea0;cursor:grab;touch-action:none;user-select:none}
    .dab-rbody{flex:1;min-width:0}
    .dab-rline{display:flex;gap:4px;align-items:center;margin:2px 0}
    .dab-rline b{color:#7a8ea0;font-weight:400;width:20px;flex:none}
    .dab-rline select,.dab-rline input{min-width:0;background:#132733;color:#fff;border:1px solid #2f4553;border-radius:4px;padding:2px 4px;font-size:11px}
    .dab-rline select{flex:1}
    .dab-rline input{width:62px;flex:none}
    .dab-rdel{color:#ed4163;cursor:pointer;padding:0 4px;flex:none}
    .dab-addrule{width:100%}
    .dab-imp{margin-top:6px;background:#0f212e;border-radius:6px;padding:6px}
    .dab-imp textarea{width:100%;height:70px;background:#132733;color:#fff;border:1px solid #2f4553;border-radius:4px;font:11px ui-monospace,monospace}
    .dab-imp input[type=file]{width:100%;font-size:11px;color:#b1bad3;margin:4px 0}
    #dab-btns{display:grid;grid-template-columns:2fr 1fr;gap:6px;margin:8px 0}
    #dab-btn{padding:8px;border:0;border-radius:6px;font-weight:700;cursor:pointer;background:#1fff20;color:#05080a}
    #dab-btn.stop{background:#ed4163;color:#fff}
    #dab-seed{padding:8px 4px;border:0;border-radius:6px;cursor:pointer;background:#2f4553;color:#fff;font-size:12px}
    #dab-seed:disabled{opacity:.6;cursor:default}
    #dab-graphhead{display:flex;justify-content:space-between;align-items:center;gap:4px;margin:2px 0}
    #dab-graphhead span{color:#b1bad3;flex:1}
    #dab-graphhead button{height:22px;padding:0 8px;font-size:11px;color:#b1bad3;border:1px solid #2f4553;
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
    #dab-logbox th,#dab-logbox td{font:inherit;text-align:right;padding:2px 0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    #dab-logbox th{position:sticky;top:0;background:#0f212e;color:#7a8ea0;padding:3px 0}
    #dab-logbox td{border-top:1px solid #1a2c38}
    #dab-logbox .c-n{width:14%;text-align:left;color:#7a8ea0}
    #dab-logbox .c-t{width:19%;text-align:left;color:#7a8ea0;font-size:9.5px}
    #dab-logbox .c-b{width:22%}
    #dab-logbox .c-p{width:19%}
    #dab-logbox .c-r{width:26%}
    #dab-logbox .win{color:#1fff20} #dab-logbox .loss{color:#ed4163}
    #dab-logbox .err{color:#ff9f43} #dab-logbox .warn{color:#feca57} #dab-logbox .info{color:#54a0ff}
    #dab-logbox td.msg{white-space:normal}
    .dab-tabs{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;margin:0 0 8px}
    .dab-tabs button{padding:6px;border-radius:6px;background:#0f212e;border:1px solid #2f4553;color:#b1bad3;font-size:12px;cursor:pointer}
    .dab-tabs button.on{background:#213743;color:#fff;border-color:#54a0ff}
    .dab-tabs button:disabled{opacity:.6;cursor:default}
    .dab-minesbox{display:block;margin:6px 0}
    .dab-mhead{display:flex;justify-content:space-between;color:#b1bad3;font-size:11px;margin-bottom:4px}
    #dab-grid{display:grid;grid-template-columns:repeat(5,1fr);gap:5px}
    .dab-tile2{aspect-ratio:1;border-radius:6px;display:flex;align-items:center;justify-content:center;font-weight:700;
      font-size:13px;color:#05080a;cursor:pointer;border:2px solid transparent;user-select:none;transition:background .2s}
    .dab-tile2.sel{border:4px solid #b56cff;box-shadow:0 0 0 2px #e6ccff,0 0 12px 3px rgba(181,108,255,.85)}
    .dab-livebar{display:grid;grid-template-columns:52px 1fr 52px;gap:6px;margin-top:8px;align-items:center}
    .dab-livebar button{height:38px;border-radius:6px;border:1px solid #2f4553;background:#213743;color:#fff;font-size:15px;font-weight:700;cursor:pointer}
    .dab-lbet{height:38px;background:#0f212e;border:1px solid #2f4553;border-radius:6px;display:flex;flex-direction:column;align-items:center;justify-content:center}
    .dab-lbet span{font-size:10px;color:#7a8ea0}
    .dab-lbet b{font-size:15px;color:#fff}
    .dab-lstart{width:100%;margin-top:6px;height:44px;border:0;border-radius:6px;font-weight:700;font-size:15px;cursor:pointer;background:#1fff20;color:#05080a}
    .dab-lstart.stop{background:#ed4163;color:#fff}
    .dab-lgraph{position:relative;height:90px;margin-top:6px;background:#0f212e;border-radius:6px}
    .dab-lgraph canvas{width:100%;height:100%;display:block}
    .dab-lgraph span{position:absolute;top:3px;right:5px;font-size:11px;font-weight:700;pointer-events:none;background:rgba(15,33,46,.85);padding:0 4px;border-radius:3px}
    .dab-by{font-size:10px;font-weight:400;color:#7a8ea0;margin-left:5px}
    #dab-btn.wait,.dab-lstart.wait{background:#ff9f43;color:#05080a}
    .dab-lbal{display:flex;justify-content:space-between;align-items:baseline;gap:6px;margin-top:8px;background:#0f212e;border-radius:6px;padding:5px 8px}
    .dab-lbal span{color:#7a8ea0;font-size:11px}
    .dab-lbal b{color:#fff;font-size:13px}
    .dab-lbal .sim{color:#54a0ff}
    .dab-mclear{width:100%;margin-top:6px;height:26px;border-radius:4px;border:1px solid #b56cff;background:transparent;color:#d9b8ff;font-size:12px;cursor:pointer}
    .dab-tile2.hit{background:#ed4163 !important;color:#fff;animation:dabflash .7s ease-out}
    .dab-tile2.locked{cursor:default}
    @keyframes dabflash{0%{transform:scale(1.12)}100%{transform:scale(1)}}
    .dab-mpay{display:flex;justify-content:space-between;background:#0f212e;border-radius:6px;padding:5px 8px;margin-top:6px}
    #dab-msel{color:#b56cff}
    #dab-mpayout{color:#fff;font-weight:700}
    .dab-mode{font-size:10px;padding:1px 6px;border-radius:8px;margin-left:6px;background:#54a0ff;color:#05080a}
    .dab-mode.real{background:#ed4163;color:#fff}
  `);

  const optionHtml = (o) => {
    const [value, label] = Array.isArray(o) ? o : [o, o];
    return `<option value="${esc(value)}">${esc(label)}</option>`;
  };

  function fieldHtml([key, label, type, opts, show]) {
    const attrs = `data-mode="${(show && show.mode) || ''}" data-strat="${(show && show.strat) || ''}" data-wallet="${(show && show.wallet) || ''}" data-game="${(show && show.game) || ''}" data-pick="${(show && show.pick) || ''}" data-mstrat="${(show && show.mstrat) || ''}" data-lstrat="${(show && show.lstrat) || ''}" data-cstrat="${(show && show.cstrat) || ''}" data-builder="${show && show.builder ? '1' : ''}"`;
    if (type === 'minesgrid') {
      return `<div class="dab-row dab-minesbox" ${attrs}>
        <div class="dab-mhead"><span id="dab-mhint">Tap tiles to choose</span><span id="dab-mgames"></span></div>
        <div id="dab-grid">${Array.from({ length: TILES }, (_, i) => `<div class="dab-tile2" data-t="${i}"></div>`).join('')}</div>
        <div class="dab-mpay"><span id="dab-msel"></span><span id="dab-mpayout"></span></div>
        <div id="dab-lbal" class="dab-lbal"><span>Balance <b id="dab-lbalv"></b></span><span id="dab-lsimw">Sim <b id="dab-lsimv" class="sim"></b></span></div>
        <div id="dab-livebar" class="dab-livebar">
          <button id="dab-lhalf" title="Halve the bet">½</button>
          <div class="dab-lbet"><span>Bet</span><b id="dab-lbetv"></b></div>
          <button id="dab-ldbl" title="Double the bet">x2</button>
        </div>
        <button id="dab-lstart" class="dab-lstart">START</button>
        <div id="dab-lgraphbox" class="dab-lgraph"><span id="dab-lgprofit">Rp 0</span><canvas id="dab-lgraph"></canvas></div>
        <button id="dab-mclear" class="dab-mclear">Clear selection</button>
      </div>`;
    }
    if (type === 'builder') {
      return `<div class="dab-row dab-builder" ${attrs}>
        <div class="dab-bhead"><span>Saved</span><select id="dab-saved"></select></div>
        <div class="dab-bhead"><span>Name</span><input id="dab-sname" placeholder="My strategy" autocomplete="off"></div>
        <div class="dab-bbtns">
          <button class="save" data-b="save">Save</button><button data-b="new">New</button>
          <button class="del" data-b="delete">Delete</button><button data-b="export">Export</button><button data-b="import">Import</button>
        </div>
        <div style="color:#b1bad3">Rules (top to bottom)</div>
        <div id="dab-rules"></div>
        <button class="dab-addrule" data-b="add">+ Add rule</button>
        <div class="dab-imp" id="dab-imp" style="display:none">
          <div style="color:#b1bad3;margin-bottom:4px">Paste a strategy, or pick a .json file</div>
          <textarea id="dab-imptext"></textarea>
          <input type="file" id="dab-impfile" accept=".json,application/json,text/plain">
          <div style="display:flex;gap:4px;justify-content:flex-end"><button data-b="doimport">Import</button><button data-b="cancelimport">Cancel</button></div>
        </div>
      </div>`;
    }
    if (type === 'limbobox') {
      return `<div class="dab-row dab-xbox" ${attrs}>
        <div id="dab-hunt" class="dab-card">
          <div class="dab-ct">Hunt progress</div>
          <div id="dab-hsteps" class="dab-steps"></div>
          <div class="dab-kv"><span id="dab-hstage"></span><span id="dab-hcount"></span></div>
          <div class="dab-hbar"><i id="dab-hfill"></i></div>
          <div class="dab-kv"><span>Hunt bets</span><span id="dab-hbets"></span></div>
          <div class="dab-kv"><span>Spent this hunt</span><span id="dab-hspent"></span></div>
          <div class="dab-kv"><span>Best payout so far</span><span id="dab-hbest" style="color:#feca57"></span></div>
          <div class="dab-kv"><span>If it hits now</span><span id="dab-hif" style="color:#1fff20"></span></div>
        </div>
        <div class="dab-kv"><span>Win chance</span><span id="dab-lchance"></span></div>
        <div class="dab-ct">Last results</div><div id="dab-lres" class="dab-chips"></div>
      </div>`;
    }
    if (type === 'huntcheck') {
      return `<div class="dab-row dab-xbox" ${attrs}><div class="dab-card">
        <div class="dab-kv dab-hchead" id="dab-hctoggle"><span id="dab-hcsum">Streak check</span><span id="dab-hcbtn" style="color:#54a0ff">▸ Show</span></div>
        <div id="dab-hcbody">
          <div class="dab-kv"><span>Planned hunts</span><input id="dab-hplan" type="number" min="1" step="1" class="dab-hcin"></div>
          <div class="dab-kv"><span>Accepted risk (%)</span><input id="dab-hriskp" type="number" min="0.01" step="any" class="dab-hcin"></div>
          <div class="dab-hcbig"><div id="dab-hcsugl" class="dab-ct"></div><div id="dab-hcsug" class="dab-hcv"></div><div id="dab-hcyou" class="dab-ct"></div></div>
          <div class="dab-kv"><span>House edge</span><span id="dab-hcedge" style="color:#ed4163"></span></div>
          <table class="dab-hct"><thead><tr><th>Losses in a row</th><th>Balance needed</th><th>Happens</th></tr></thead><tbody id="dab-hctab"></tbody></table>
        </div></div></div>`;
    }
    if (type === 'crashbox') {
      return `<div class="dab-row dab-xbox" ${attrs}>
        <div id="dab-csetup" class="dab-csetup"></div>
        <div class="dab-cround"><div id="dab-cmult">–</div><div id="dab-cstat">Waiting for the next round</div></div>
        <div class="dab-ct">Last rounds</div><div id="dab-cres" class="dab-chips"></div>
        <div id="dab-cman">
          <div class="dab-kv"><span>Bet amount (IDR)</span><span class="dab-camt"><input id="dab-camt" type="number" step="any" min="0"><button id="dab-chalf">½</button><button id="dab-cdbl">x2</button></span></div>
          <div class="dab-kv"><span>Auto cashout (x, 0 = off)</span><input id="dab-cauto" type="number" step="any" min="0"></div>
          <div class="dab-kv"><span>Profit on win</span><span id="dab-cwin" style="color:#1fff20"></span></div>
          <button id="dab-cbtn" class="dab-cbtn">Bet</button>
        </div>
        <div id="dab-cacund" class="dab-card">
          <div class="dab-ct">Cycle (auto cashout)</div>
          <div id="dab-csteps" class="dab-steps"></div>
          <div id="dab-clast" class="dab-kv" style="display:none"><span id="dab-clastl"></span><span id="dab-clastv"></span></div>
          <div class="dab-kv"><span>Next round</span><span id="dab-cnext"></span></div>
        </div>
      </div>`;
    }
    if (type === 'chatinfo') {
      return `<div class="dab-row dab-chatrow" ${attrs}><span id="dab-chatInfo" class="dab-info"></span><button id="dab-chatlearn" title="Forget the chat room and learn it again">Re-learn</button></div>`;
    }
    if (type === 'textarea') {
      return `<div class="dab-row dab-ta" ${attrs}><label>${label}</label><textarea id="dab-${key}" rows="5" spellcheck="false"></textarea></div>`;
    }
    let ctl;
    if (type === 'select') ctl = `<select id="dab-${key}">${opts.map(optionHtml).join('')}</select>`;
    else if (type === 'info') ctl = `<span id="dab-${key}" class="dab-info"></span>`;
    else if (type === 'radio') {
      ctl = `<div class="dab-radios" id="dab-${key}">${opts.map(([v, l]) =>
        `<label data-v="${v}"><input type="radio" name="dab-${key}" id="dab-${key}-${v}" value="${v}">${l}</label>`).join('')}</div>`;
    } else ctl = `<input id="dab-${key}" type="${type}" step="any" autocomplete="off">`;
    return `<div class="dab-row" ${attrs}><label>${label}</label>${ctl}</div>`;
  }

  const panel = document.createElement('div');
  panel.id = 'dab-panel';
  panel.innerHTML = `
    <div id="dab-head" title="Drag to move, tap to collapse">
      <span><span style="color:#7a8ea0;margin-right:4px">⠿</span>Originals Elevated<span class="dab-by">by Acund - ${esc(VERSION)}</span><span id="dab-modetag" class="dab-mode"></span></span>
      <span id="dab-toggle">–</span></div>
    <div class="dab-body">
      <div id="dab-balbox"><div id="dab-balrow"><span>Balance</span><span id="dab-bal">…</span></div>
        <div id="dab-simrow"><span id="dab-simbal"></span><button id="dab-topup">+ Top up 10.000.000</button></div></div>
      <div class="dab-tabs" id="dab-tabs">${GAMES.map(([g, l]) => `<button data-game="${g}">${l}</button>`).join('')}</div>
      ${FIELDS.map(fieldHtml).join('')}
      <div id="dab-btns"><button id="dab-btn">START</button><button id="dab-seed">↻ Change seed</button></div>
      <div id="dab-graphhead"><span>Profit (since reset)</span>
        <button id="dab-export" title="Download every bet since Reset">⤓ Export CSV</button>
        <button id="dab-reset" title="Clear graph, records and stats">↻ Reset</button></div>
      <div id="dab-sessprofit">Rp 0</div>
      <div id="dab-graphbox"><canvas id="dab-graph"></canvas><div id="dab-tip"></div></div>
      <div id="dab-records"></div>
      <div id="dab-stats"></div>
      <div id="dab-logbox"><table>
        <thead><tr><th class="c-n">#</th><th class="c-t">Time</th><th class="c-b">Bet</th><th class="c-p">Payout</th><th class="c-r">Profit</th></tr></thead>
        <tbody id="dab-log"></tbody></table></div>
    </div>`;
  document.body.appendChild(panel);

  const $ = (id) => panel.querySelector('#dab-' + id);

  /* ---------- form <-> settings ---------- */

  function getField(key, type) {
    if (type === 'radio') { const c = panel.querySelector(`input[name="dab-${key}"]:checked`); return c ? c.value : cfg[key]; }
    return $(key).value;
  }
  function setField(key, type, value) {
    if (type === 'radio') {
      panel.querySelectorAll(`input[name="dab-${key}"]`).forEach((r) => { r.checked = r.value === value; });
      return;
    }
    $(key).value = value;
  }
  function setDisabled(key, type, off) {
    if (type === 'radio') panel.querySelectorAll(`input[name="dab-${key}"]`).forEach((r) => { r.disabled = off; });
    else $(key).disabled = off;
  }
  const modeNow = () => getField('mode', 'radio');

  function writeForm() {
    for (const [key, , type] of INPUTS) setField(key, type, cfg[key]);
    $('sname').value = cfg[NK()] || '';
    renderSaved();
    renderRules();
    updateMultiplier();
    updateVisibility();
    updateConversions();
  }

  function readForm() {
    for (const [key, , type] of INPUTS) {
      const v = getField(key, type);
      cfg[key] = type === 'number' ? (parseFloat(String(v).replace(',', '.')) || 0) : v;
    }
    cfg.target = round4(cfg.target); // target is the source of truth; chance follows it
    cfg.chance = chanceFromTarget(cfg.condition, cfg.target);
    cfg[NK()] = $('sname').value.trim();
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
    if (!isIdr()) {
      const coin = walletName();
      $('rateInfo').textContent = state.rate > 0 ? `1 ${coin} = ${idr(state.rate)} (CoinGecko)` : 'loading…';
      const base = parseFloat($(isMines() ? 'mBaseBet' : $('strategy').value === 'wager' ? 'wagerBet' : 'baseBet').value) || 0;
      $('baseCoin').textContent = state.rate > 0 ? `≈ ${num(round8(base / state.rate), 8)} ${coin}` : '–';
    }
    updateBalanceBox();
  }

  function updateBalanceBox() {
    let txt = '…';
    if (state.balance != null) {
      if (isIdr()) txt = idr(state.balance);
      else txt = `${num(state.balance, 8)} ${walletName()}` + (state.rate > 0 ? ` ≈ ${idr(state.balance * state.rate)}` : '');
    } else if (state.balanceErr) txt = '–';
    $('bal').textContent = txt;
    const sim = modeNow() === 'simulation';
    $('simrow').style.display = sim ? '' : 'none';
    $('simbal').textContent = 'Sim: ' + idr(state.running ? state.simBalance : cfg.simBalance);
    $('lbalv').textContent = txt;
    $('lsimv').textContent = idr(state.running ? state.simBalance : cfg.simBalance);
    $('lsimw').style.display = sim ? '' : 'none';
  }

  function updateVisibility() {
    const mode = modeNow() === 'simulation' ? 'sim' : 'real';
    const sv = $('strategy').value;
    const strat = sv === 'acund148' ? 'acund' : sv;
    const wallet = $('currency').value === 'idr' ? 'idr' : 'crypto';
    const game = cfg.game, pick = $('mPick').value, mstrat = $('mStrat').value, lstrat = $('lStrat').value, cstrat = $('cStrat').value;
    panel.querySelectorAll('.dab-row').forEach((row) => {
      const m = row.dataset.mode, s = row.dataset.strat, w = row.dataset.wallet, g = row.dataset.game, pk = row.dataset.pick;
      const ms = row.dataset.mstrat, ls = row.dataset.lstrat, cs = row.dataset.cstrat;
      let show = (!m || m === mode) && (!s || s.split(' ').includes(strat)) && (!w || w === wallet) &&
        (!g || g.split(' ').includes(game)) && (!pk || pk === pick) && (!ms || ms.split(' ').includes(mstrat)) &&
        (!ls || ls.split(' ').includes(lstrat)) && (!cs || cs.split(' ').includes(cstrat));
      if (row.dataset.builder) show = (game === 'dice' && strat === 'stake') || (game === 'mines' && mstrat === 'stake');
      row.style.display = show ? '' : 'none';
    });
    $('mRank').closest('.dab-row').style.display = game === 'mines' && (mstrat === 's30' || ((mstrat === 'custom' || mstrat === 'stake') && pick === 'heatmap')) ? '' : 'none';
    const rec = game === 'dice' && sv === 'wager' && state.wager.recovering;
    if (rec) panel.querySelector('.dab-minesbox').style.display = '';
    const live = mstrat === 'live' && !rec;
    $('mclear').style.display = !rec && (((mstrat === 'custom' || mstrat === 'stake') && pick === 'manual') || mstrat === 'live') ? '' : 'none';
    $('livebar').style.display = live ? '' : 'none';
    $('lbal').style.display = live ? '' : 'none';
    $('lstart').style.display = live ? '' : 'none';
    $('lgraphbox').style.display = live ? '' : 'none';
    $('speed').closest('.dab-row').style.display = (game === 'dice' && strat === 'custom') || (game === 'limbo' && lstrat === 'custom') ? '' : 'none';
    $('hunt').style.display = lstrat === 'hunt' ? '' : 'none';
    $('cman').style.display = cstrat === 'manual' ? '' : 'none';
    $('cacund').style.display = cstrat === 'acund' ? '' : 'none';
    $('btn').style.display = game === 'crash' && cstrat === 'manual' ? 'none' : '';
    $('seed').style.display = game === 'crash' ? 'none' : '';
    const chatOn = $('chatOn').value === 'on'; // phrases and status only when chat is On
    panel.querySelector('.dab-chatrow').style.display = chatOn ? '' : 'none';
    $('chatPhrases').closest('.dab-row').style.display = chatOn ? '' : 'none';
    $('tabs').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.game === game));
    const tag = $('modetag');
    tag.textContent = mode === 'sim' ? 'SIM' : 'REAL';
    tag.classList.toggle('real', mode === 'real');
    $('mode').querySelectorAll('label').forEach((l) => {
      l.classList.toggle('on', l.dataset.v === modeNow());
      l.classList.toggle('real', l.dataset.v === 'real');
    });
    updateBalanceBox();
  }

  function renderSeedButton() {
    const b = $('seed');
    const waiting = state.seedPending || state.seedBusy;
    b.disabled = waiting;
    b.textContent = !waiting ? '↻ Change seed' : state.seedWaitLogged ? 'After ladder…' : 'Changing…';
  }

  function render() {
    try { if (bubble.classList.contains('show')) updateBubble(); } catch (e) { /* bubble not built yet */ }
    const btn = $('btn');
    btn.textContent = state.running ? 'STOP' : 'START';
    btn.classList.toggle('stop', state.running);
    if (state.running && state.stopAfterLadder) btn.textContent = 'Stopping after ladder…';
    btn.classList.toggle('wait', !!(state.running && state.stopAfterLadder));
    $('lstart').textContent = btn.textContent;
    $('lstart').classList.toggle('stop', state.running);
    $('lstart').classList.toggle('wait', !!(state.running && state.stopAfterLadder));
    $('reset').textContent = state.resetAfterLadder ? 'Reset after ladder…' : '↻ Reset';
    $('lbetv').textContent = idr(cfg.mBaseBet);
    for (const [key, , type] of INPUTS) setDisabled(key, type, state.running && LOCKED_WHILE_RUNNING.includes(key));
    $('tabs').querySelectorAll('button').forEach((b) => { b.disabled = state.running; });

    const secs = state.startedAt ? (performance.now() - state.startedAt) / 1000 : 0;
    const speed = secs > 0 ? num(state.bets / secs, 1) : '0';
    const ping = state.rttCount ? num(Math.round(state.rttSum / state.rttCount), 0) + ' ms' : '–';

    let next = '–';
    if (isCrash()) next = cfg.cStrat === 'acund' && state.running ? crashAcundText() : '–';
    else if (isLimbo() && state.startedAt) {
      const b = limboPlan();
      next = `${idr(b.amount)} @${xMult(b.target)}` + (b.step ? ` (step ${b.step}, base ${idr(b.base)})` : '') + (b.hunt ? ` (${b.stage ? 'stage ' + b.stage : 'pre-roll'})` : '');
    } else if (state.startedAt && state.stake) {
      const b = planNext();
      next = b.game === 'mines'
        ? (b.waiting && b.live ? `${idr(b.amount)} once you pick tiles`
          : b.waiting ? `${idr(b.amount)}, ${b.wantTiles} tile${b.wantTiles > 1 ? 's' : ''} (step ${b.step}) when 5 tiles tie`
          : `${idr(b.amount)}, ${b.fields.length} tiles @${xMult(b.mult)}` + (b.step ? ` (step ${b.step}, base ${idr(b.base)})` : '') +
            (b.s30 && state.s30 ? ` (${state.s30.lost ? 'recovery, ' : ''}streak ${state.s30.streak}/${s30Target()})` : '') +
            (b.ladder ? `, spent ${idr(b.spent || 0)}` : ''))
        : `${idr(b.amount)} @${xMult(b.mult)} ${b.cond === 'above' ? 'over' : 'under'}` + (b.step ? ` (step ${b.step}, base ${idr(b.base)})` : '');
    }
    let status = '';
    if (state.running && state.preheat > 0)
      status = `<span class="full" style="color:#54a0ff">Pre-heating ${PREHEAT - state.preheat}/${PREHEAT}</span>`;
    else if (state.running && isMines() && cfg.mStrat === 'm148' && !state.m148.picks.length) {
      const g = topGroup();
      status = `<span class="full" style="color:#54a0ff">Waiting: ${g.tiles.length} tiles tied at ${g.max}</span>`;
    } else if (state.running && isMines() && cfg.mStrat === 'live' && !cfg.mLive.length) {
      status = `<span class="full" style="color:#54a0ff">No tiles chosen: playing Rp 0</span>`;
    } else if (isMines() && cfg.mStrat === 's30' && state.startedAt && state.s30) {
      const c = state.s30;
      status = `<span class="full" style="color:${c.lost ? '#feca57' : '#54a0ff'}">Challenge #${c.no}: streak ${c.streak}/${s30Target()}${c.lost ? ' · recovery bet' : ''} · ${signed(idr(c.net), c.net)}</span>`;
    } else if (isMines() && cfg.mStrat === 'spam' && state.startedAt)
      status = `<span class="full" style="color:#54a0ff">Ladder: ${state.spam.tiles.length} tiles, spent ${idr(state.spam.spent)}</span>`;
    if (!status && !isMines() && isWager()) {
      const w = state.wager;
      const lad = `ladder ${w.ladder.tiles.length} tiles, spent ${idr(w.ladder.spent)}`;
      status = w.recovering && w.bonus
        ? `<span class="full" style="color:#feca57">Status: Recovery, playing +1 ladder (${lad})</span>`
        : w.recovering
        ? `<span class="full" style="color:#feca57">Status: Recovery, ${idr(Math.max(0, w.loss))} left to recover (${lad})</span>`
        : `<span class="full" style="color:#54a0ff">Status: Wager (loss ${idr(w.loss)} / ${idr(cfg.wagerLimit)})</span>`;
    }

    const sp = $('sessprofit');
    sp.textContent = signed(idr(sess.profit), sess.profit);
    sp.style.color = sess.profit >= 0 ? '#1fff20' : '#ed4163';

    $('records').innerHTML = `
      <div class="dab-tile"><div>Longest win streak</div><div style="color:#1fff20">${num(sess.maxWin, 0)}</div></div>
      <div class="dab-tile"><div>Longest lose streak</div><div style="color:#ed4163">${num(sess.maxLose, 0)}</div></div>
      <div class="dab-tile"><div>Highest profit</div><div style="color:#1fff20">${signed(idr(sess.peak), sess.peak)}</div></div>
      <div class="dab-tile"><div>Lowest loss</div><div style="color:#ed4163">${idr(sess.trough)}</div></div>
      <div class="dab-tile" style="grid-column:1/3"><div>Highest bet (all games)</div><div style="color:#feca57">${idr(maxBetAll)}</div></div>`;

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
    if (isLimbo()) renderLimbo();
    if (isCrash()) renderCrash();
    drawGraphSoon();
  }

  function chipsHtml(list, okAt) {
    return list.map((x) => `<span class="${okAt && x >= okAt ? 'w' : ''}">${xMult(x)}</span>`).join('');
  }
  // Payout hunt: what the 4 rising stages cost, and how often a hunt gets through them without a hit.
  function renderHuntRisk() {
    const per = Math.max(1, Math.floor(cfg.hStage) || 1), pre = Math.max(0, Math.floor(cfg.hPre) || 0);
    const cost = [1, 2, 3, 4].reduce((a, k) => a + per * minBet(Math.round(cfg.hBet * k / 4)), 0);
    const p = Math.min(1, 0.99 / Math.max(1.01, cfg.hTarget || 1.01));
    const miss = Math.pow(1 - p, pre + 4 * per) * 100;
    $('hRisk').textContent = `${idr(cost)} (about ${miss < 1 ? num(miss, 2) : num(Math.round(miss), 0)}% of hunts)`;
  }
  // Streak check: what an all-loss hunt costs, how often it happens, and a balance that matches your risk.
  function huntLossBets(max) { // bets of a hunt that never hits (after the pre-roll), same rules as huntStage
    const per = Math.max(1, Math.floor(cfg.hStage) || 1), T = Math.max(1.01, cfg.hTarget || 1.01);
    const out = []; let spent = 0;
    for (let i = 0; i < max; i++) {
      const k = Math.floor(i / per);
      const fixed = minBet(Math.round(k < 4 ? cfg.hBet * (k + 1) / 4 : cfg.hBet));
      const a = Math.max(fixed, minBet(Math.ceil(spent / (T - 1))));
      out.push(a); spent += a;
      if (spent > 1e18) break;
    }
    return out;
  }
  function huntBalanceNow() {
    if (isSim()) return state.running ? state.simBalance : cfg.simBalance;
    if (state.balance == null) return null;
    return isIdr() ? state.balance : state.rate > 0 ? state.balance * state.rate : null;
  }
  const fmtBig = (v) => (v >= 1e9 ? `Rp ${num(v / 1e9, 2)} miliar` : v >= 1e6 ? `Rp ${num(v / 1e6, v >= 1e8 ? 0 : 1)} juta` : idr(Math.round(v)));
  const fmtOdds = (p) => (p <= 0 ? 'never' : p >= 0.5 ? 'most hunts' : `1 in ${num(Math.round(1 / p), 0)} hunts`);
  function renderHuntCheck() {
    const T = Math.max(1.01, cfg.hTarget || 1.01), q = 1 - Math.min(1, 0.99 / T);
    const pre = Math.max(0, Math.floor(cfg.hPre) || 0);
    const bets = huntLossBets(600);
    const cum = []; bets.reduce((a, b, i) => (cum[i] = a + b), 0);
    // needed(n): lose n in a row and still place bet n+1
    const needed = (n) => (n < bets.length ? (n > 0 ? cum[n - 1] : 0) + bets[n] : Infinity);
    const pAtLeast = (n) => Math.pow(q, pre + n); // a hunt reaches n losing paid bets
    const bal = huntBalanceNow();
    let cover = null;
    if (bal != null) { cover = 0; while (cover + 1 < bets.length && needed(cover + 1) <= bal) cover++; if (needed(0) > bal) cover = -1; }
    const H = Math.max(1, Math.floor(cfg.hPlan) || 1), risk = Math.min(0.99, Math.max(0.0001, (cfg.hRiskPct || 5) / 100));
    const perHunt = 1 - Math.pow(1 - risk, 1 / H);
    let N = 0; while (N < bets.length - 1 && pAtLeast(N + 1) > perHunt) N++;
    $('hcsugl').textContent = `Suggested balance (survives ${N} losses in a row)`;
    $('hcsug').textContent = needed(N) === Infinity ? 'too large to show' : fmtBig(needed(N));
    if (cover != null && cover >= 0) {
      const wipe = 1 - Math.pow(1 - pAtLeast(cover + 1), H);
      $('hcyou').textContent = `Your balance ${fmtBig(bal)}: about ${wipe >= 0.995 ? 'certain' : num(wipe * 100, wipe < 0.1 ? 1 : 0) + '%'} chance of a wipe-out in ${num(H, 0)} hunts`;
    } else $('hcyou').textContent = bal == null ? 'Your balance: not loaded yet' : 'Your balance is below the first bet';
    let ew = 0;
    for (let i = 0; i < bets.length; i++) { const pr = Math.pow(q, pre + i); if (pr < 1e-15) break; ew += bets[i] * pr; }
    $('hcedge').textContent = `about −${fmtBig(ew * 0.01 * 100)} per 100 hunts`;
    const rows = [...new Set([30, 40, 50, 60, 70, N, cover != null && cover > 0 ? cover : 30])].filter((n) => n > 0 && n < bets.length).sort((a, b) => a - b);
    $('hctab').innerHTML = rows.map((n) => `<tr class="${n === cover ? 'you' : ''}"><td>${n}${n === cover ? ' (you)' : ''}</td><td>${fmtBig(needed(n))}</td><td>${fmtOdds(pAtLeast(n))}</td></tr>`).join('');
    $('hcsum').textContent = cover == null ? 'Streak check' : cover < 0 ? 'Streak check: balance below the first bet' : `Streak check: covers about ${cover} losses`;
    $('hcbtn').textContent = cfg.hShowCheck ? '▾ Hide' : '▸ Show';
    $('hcbody').style.display = cfg.hShowCheck ? '' : 'none';
  }
  function renderLimbo() {
    renderHuntRisk();
    const tgt = cfg.lStrat === 'hunt' ? cfg.hTarget : cfg.lStrat === 'acund' ? X_ACUND[state.lAcund.step].x : cfg.lTarget;
    $('lchance').textContent = num(99 / Math.max(1.01, tgt || 1.01), 4) + '%';
    $('lres').innerHTML = chipsHtml(state.lRes, tgt);
    if (cfg.lStrat !== 'hunt') return;
    const h = state.hunt, cur = huntStage(h.placed);
    const pre = Math.max(0, Math.floor(cfg.hPre) || 0);
    const steps = [];
    if (pre > 0) steps.push([0, 'Pre']);
    const lastShown = Math.max(5, cur.stage + 1);
    for (let k = 1; k <= lastShown && steps.length < 7; k++) {
      const label = k <= 4 ? num(minBet(Math.round(cfg.hBet * k / 4)), 0) : k === cur.stage ? num(cur.amount, 0) : 'BE';
      if (k >= cur.stage - 4) steps.push([k, label]);
    }
    $('hsteps').innerHTML = steps.map(([k, l]) => `<div class="${k < cur.stage ? 'done' : k === cur.stage ? 'now' : ''}">${l}</div>`).join('');
    $('hstage').textContent = cur.stage === 0 ? 'Pre-roll · Rp 0' : `Stage ${cur.stage} · ${idr(cur.amount)}${cur.be ? ' (break-even)' : ''}`;
    $('hcount').textContent = `${num(cur.inStage, 0)} / ${num(cur.len, 0)} bets`;
    $('hfill').style.width = Math.min(100, (cur.inStage / Math.max(1, cur.len)) * 100) + '%';
    $('hbets').textContent = num(h.placed, 0) + (pre ? ` (${num(Math.min(h.placed, pre), 0)} pre-roll)` : '') + (h.hits ? ` · hits so far: ${h.hits}` : '');
    $('hspent').textContent = idr(h.spent);
    $('hbest').textContent = h.best ? xMult(h.best) : '–';
    const win = round2(cur.amount * (cfg.hTarget - 1) - h.spent);
    $('hif').textContent = signed(idr(win), win);
    $('hif').style.color = win >= 0 ? '#1fff20' : '#ed4163';
  }

  /* ---------- bet log (newest on top, last 50 rows) ---------- */

  function addRow(tr) {
    const body = $('log');
    body.prepend(tr);
    while (body.childElementCount > 50) body.lastChild.remove();
  }

  function logBet(r, net) {
    const cls = r.won ? 'win' : 'loss';
    const pay = r.hits && !r.won ? '💣' + (r.hits.length > 1 ? '×' + r.hits.length : '') : r.result != null ? xMult(r.result) : xMult(r.mult);
    const tr = document.createElement('tr');
    if (r.betId) tr.title = 'Stake bet ID ' + fmtBetId(r.betId) + (r.mines && r.mines.length ? ' · mines on tiles ' + r.mines.map((m) => m + 1).join(', ') : '');
    tr.innerHTML = `<td class="c-n">${num(sess.bets, 0)}</td><td class="c-t">${clock()}</td><td class="c-b">${num(r.amount)}</td>` +
      `<td class="c-p ${cls}">${pay}</td><td class="c-r ${cls}">${signed(num(net), net)}</td>`;
    addRow(tr);
  }

  function log(msg, cls = 'info') {
    const tr = document.createElement('tr');
    const n = document.createElement('td'); n.className = 'c-n';
    const t = document.createElement('td'); t.className = 'c-t'; t.textContent = clock();
    const m = document.createElement('td'); m.colSpan = 3; m.className = 'msg ' + cls; m.textContent = msg;
    tr.append(n, t, m);
    addRow(tr);
  }

  /* ---------- Stake Original Strategy builder ---------- */

  function renderSaved() {
    const sel = $('saved');
    const names = Object.keys(S()).sort((a, b) => a.localeCompare(b));
    sel.innerHTML = `<option value="">— not saved —</option>` + names.map((n) => optionHtml([n, n])).join('');
    sel.value = S()[cfg[NK()]] ? cfg[NK()] : '';
  }

  function ruleHtml(rule, i) {
    const profit = PROFIT_TRIGGERS.includes(rule.on);
    const noVal = NO_VALUE_ACTIONS.includes(rule.act);
    const sel = (field, opts, val) => `<select data-f="${field}">${opts.map(optionHtml).join('')}</select>`
      .replace(`value="${esc(val)}"`, `value="${esc(val)}" selected`);
    return `<div class="dab-rule" data-i="${i}">
      <div class="dab-grip" title="Drag to reorder">⠿</div>
      <div class="dab-rbody">
        <div class="dab-rline"><b>On</b>${sel('on', TRIGGERS, rule.on)}
          ${profit ? `<input data-f="amt" type="number" step="any" value="${esc(rule.amt)}" title="IDR">`
                   : `<input data-f="n" type="number" step="1" min="1" value="${esc(rule.n)}">${sel('of', BET_TYPES, rule.of)}`}
          <span class="dab-rdel" data-del="${i}" title="Delete rule">✕</span></div>
        <div class="dab-rline"><b>Do</b>${sel('act', curActions(), rule.act)}
          ${noVal ? '' : `<input data-f="val" type="number" step="any" value="${esc(rule.val)}">`}</div>
      </div></div>`;
  }

  function renderRules() {
    $('rules').innerHTML = cfg[RK()].length
      ? cfg[RK()].map(ruleHtml).join('')
      : `<div style="color:#7a8ea0;padding:6px 2px">No rules yet. Tap "+ Add rule".</div>`;
  }

  function rulesChanged(rerender) {
    saveCfg();
    if (rerender) renderRules();
  }

  // Edit a rule in place (applies from the next bet, also during a run).
  $('rules').addEventListener('input', (e) => {
    const f = e.target.dataset.f, card = e.target.closest('.dab-rule');
    if (!f || !card) return;
    const rule = cfg[RK()][+card.dataset.i];
    const v = e.target.value;
    const reshape = (f === 'on' && PROFIT_TRIGGERS.includes(v) !== PROFIT_TRIGGERS.includes(rule.on)) ||
                    (f === 'act' && NO_VALUE_ACTIONS.includes(v) !== NO_VALUE_ACTIONS.includes(rule.act));
    rule[f] = e.target.type === 'number' ? (parseFloat(v) || 0) : v;
    rulesChanged(reshape);
  });
  $('rules').addEventListener('click', (e) => {
    const d = e.target.dataset.del;
    if (d == null) return;
    cfg[RK()].splice(+d, 1);
    rulesChanged(true);
  });

  // Drag a rule up or down by its ⠿ handle.
  let ruleDrag = null;
  $('rules').addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.dab-grip');
    if (!grip) return;
    const card = grip.closest('.dab-rule');
    ruleDrag = { card, id: e.pointerId };
    card.classList.add('dragging');
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  $('rules').addEventListener('pointermove', (e) => {
    if (!ruleDrag || e.pointerId !== ruleDrag.id) return;
    const list = $('rules');
    const others = [...list.querySelectorAll('.dab-rule')].filter((c) => c !== ruleDrag.card);
    const before = others.find((c) => { const r = c.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    if (before) { if (ruleDrag.card.nextSibling !== before) list.insertBefore(ruleDrag.card, before); }
    else if (list.lastElementChild !== ruleDrag.card) list.appendChild(ruleDrag.card);
    e.preventDefault();
  });
  const endRuleDrag = (e) => {
    if (!ruleDrag || e.pointerId !== ruleDrag.id) return;
    ruleDrag.card.classList.remove('dragging');
    const order = [...$('rules').querySelectorAll('.dab-rule')].map((c) => cfg[RK()][+c.dataset.i]);
    ruleDrag = null;
    cfg[RK()] = order;
    rulesChanged(true);
  };
  $('rules').addEventListener('pointerup', endRuleDrag);
  $('rules').addEventListener('pointercancel', endRuleDrag);

  function uniqueName(name) {
    if (!S()[name]) return name;
    let i = 2;
    while (S()[`${name} (${i})`]) i++;
    return `${name} (${i})`;
  }

  function cleanRule(r) {
    const pick = (v, opts, d) => (opts.some((o) => o[0] === v) ? v : d);
    const base = NEW_RULE();
    return {
      on: pick(r && r.on, TRIGGERS, base.on), n: Math.max(1, Math.floor(Number(r && r.n) || 1)),
      of: pick(r && r.of, BET_TYPES, base.of), amt: Number(r && r.amt) || 0,
      act: pick(r && r.act, curActions(), base.act), val: Number(r && r.val) || 0,
    };
  }

  function loadStrategy(name) {
    if (!S()[name]) return;
    cfg[NK()] = name;
    cfg[RK()] = S()[name].rules.map(cleanRule);
    $('sname').value = name;
    saveCfg();
    renderRules();
    if (state.running && (cfg.game === 'mines' ? cfg.mStrat === 'stake' : isStake())) { if (cfg.game === 'mines') state.mstake = newMStake(); else state.stake = newStakeState(); log(`Loaded "${name}": restart from base bet`, 'info'); }
  }

  let deleteArmed = null;
  panel.querySelector('.dab-builder').addEventListener('click', (e) => {
    const b = e.target.dataset && e.target.dataset.b;
    if (!b) return;
    const name = $('sname').value.trim();
    if (b === 'add') { cfg[RK()].push(NEW_RULE()); rulesChanged(true); }
    if (b === 'save') {
      if (!name) { log('Type a name for the strategy first', 'err'); return; }
      S()[name] = { rules: cfg[RK()].map(cleanRule) };
      cfg[NK()] = name;
      saveStrats(); saveCfg(); renderSaved();
      log(`Strategy "${name}" saved`, 'info');
    }
    if (b === 'new') {
      cfg[NK()] = ''; cfg[RK()] = [NEW_RULE()];
      $('sname').value = ''; saveCfg(); renderSaved(); renderRules();
    }
    if (b === 'delete') {
      const sel = $('saved').value;
      if (!sel) { log('Pick a saved strategy to delete', 'err'); return; }
      if (deleteArmed !== sel) {
        deleteArmed = sel; e.target.textContent = 'Tap again';
        setTimeout(() => { deleteArmed = null; e.target.textContent = 'Delete'; }, 3000);
        return;
      }
      delete S()[sel]; deleteArmed = null; e.target.textContent = 'Delete';
      saveStrats(); renderSaved();
      log(`Strategy "${sel}" deleted`, 'info');
    }
    if (b === 'export') {
      const label = name || 'Strategy';
      const text = JSON.stringify({ app: 'originals-elevated', v: 1, game: cfg.game, name: label, rules: cfg[RK()].map(cleanRule) }, null, 1);
      download(fileSafe(label) + '.json', text, 'application/json');
      if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
      log(`Strategy "${label}" exported (file + clipboard)`, 'info');
    }
    if (b === 'import') { $('imp').style.display = ''; $('imptext').value = ''; }
    if (b === 'cancelimport') $('imp').style.display = 'none';
    if (b === 'doimport') {
      let data;
      try { data = JSON.parse($('imptext').value); } catch (err) { log('Import: not a valid strategy', 'err'); return; }
      if (data.game && data.game !== cfg.game) { log(`Import: this strategy is for ${data.game === 'mines' ? 'Mines' : 'Dice'}. Open that tab to import it.`, 'err'); return; }
      const list = Array.isArray(data.strategies) ? data.strategies : [data];
      let last = '';
      for (const s of list) {
        if (!s || !Array.isArray(s.rules)) continue;
        last = uniqueName(String(s.name || 'Imported').trim() || 'Imported');
        S()[last] = { rules: s.rules.map(cleanRule) };
      }
      if (!last) { log('Import: no rules found', 'err'); return; }
      saveStrats(); renderSaved(); loadStrategy(last); renderSaved();
      $('imp').style.display = 'none';
      log(`Strategy "${last}" imported`, 'info');
    }
  });
  $('impfile').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => { $('imptext').value = rd.result; };
    rd.readAsText(f);
  });
  $('saved').addEventListener('change', (e) => { e.stopPropagation(); if (e.target.value) { loadStrategy(e.target.value); renderSaved(); } });
  $('sname').addEventListener('change', (e) => { e.stopPropagation(); cfg[NK()] = e.target.value.trim(); saveCfg(); });

  /* ---------- Mines grid: bomb counts as a heatmap, chosen tiles outlined ---------- */

  // Games since last bomb: 0 red · 1–5 orange · 6–10 light green · more than 10 (or never bombed) dark green
  function heatStyle(i) {
    const n = heat.since[i];
    if (!heat.bombed[i] || n > 10) return ['#0e8a3e', '#eafff0'];
    if (n === 0) return ['#ed4163', '#ffffff'];
    if (n <= 5) return ['#f5a623', '#05080a'];
    return ['#9be15d', '#05080a'];
  }

  let previewCache = null;
  function previewPicks() { // heatmap picks shown between games (stable until the heatmap changes)
    const key = heat.since.join(',') + '|' + cfg.mHeatN + '|' + cfg.mMines + '|' + cfg.mRank + '|' + cfg.mStrat + '|' + cfg.s30Tiles;
    if (!previewCache || previewCache.key !== key) previewCache = { key, picks: minesPicks() };
    return previewCache.picks;
  }

  function renderGrid(hits = [], played = null) {
    if (played === undefined) played = null;
    const rec = recView();
    const picks = played || (rec ? state.wager.ladder.tiles : cfg.mStrat === 'spam' ? state.spam.tiles : cfg.mStrat === 'm148' ? (state.m148.picks.length ? state.m148.picks : state.m148.shown)
      : cfg.mStrat === 'live' ? cfg.mLive
      : cfg.mStrat === 's30' || cfg.mPick === 'heatmap' ? previewPicks() : cfg.mSelected);
    $('grid').querySelectorAll('.dab-tile2').forEach((el) => {
      const i = +el.dataset.t;
      const [bg, fg] = heatStyle(i);
      el.style.background = bg;
      el.style.color = fg;
      el.textContent = heat.since[i];
      el.classList.toggle('sel', picks.includes(i));
      el.classList.toggle('locked', rec || (cfg.mStrat === 'live' ? heat.since[i] < LIVE_MIN_SCORE : (!usesPick() || cfg.mPick === 'heatmap')));
      if (hits.includes(i)) { el.classList.remove('hit'); void el.offsetWidth; el.classList.add('hit'); setTimeout(() => el.classList.remove('hit'), 900); }
    });
    const k = picks.length, m = minesN();
    $('mgames').textContent = `${num(heat.games, 0)} games`;
    $('mhint').textContent = rec ? 'Recovery ladder (Mines Ladder)' : cfg.mStrat === 'spam' ? 'Ladder tiles (random)' : cfg.mStrat === 'm148' ? 'Bets when 5 tiles tie'
      : cfg.mStrat === 'live' ? `Tap tiles with ${LIVE_MIN_SCORE}+ (max ${liveMax()})`
      : cfg.mStrat === 's30' || cfg.mPick === 'heatmap' ? (heatRank() > 1 ? `Heatmap rank ${heatRank()}: ${k} tiles` : `Picks ${k} longest without bomb`) : 'Tap tiles to choose';
    $('msel').textContent = rec ? `${k} tiles` : cfg.mStrat === 'live' ? `${k}/${liveMax()} tiles chosen` : k ? `${k} tiles chosen` : 'No tiles chosen';
    $('mpayout').textContent = k && k <= TILES - m ? `${xMult(minesMult(m, k))} · ${num(minesChance(m, k) * 100, 1)}% chance` : '–';
  }

  /* ---------- PnL graph (green above 0, red below) ---------- */

  let graphHover = null, lastGraphDraw = 0, graphTimer = null;

  function drawGraphSoon() {
    const now = performance.now();
    if (now - lastGraphDraw > 100) { lastGraphDraw = now; drawGraph(); return; }
    if (!graphTimer) graphTimer = setTimeout(() => { graphTimer = null; lastGraphDraw = performance.now(); drawGraph(); }, 120);
  }

  function drawGraph() {
    paintGraph($('graph'), true);
    const lb = $('lgraphbox');
    if (lb.style.display !== 'none') {
      paintGraph($('lgraph'), false);
      const lp = $('lgprofit');
      lp.textContent = signed(idr(sess.profit), sess.profit);
      lp.style.color = sess.profit >= 0 ? '#1fff20' : '#ed4163';
    }
  }

  function paintGraph(cv, withTip) {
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

    if (!withTip) return;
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

  // Mines Ladder in the middle of a ladder: STOP / Reset wait until it wins or runs out.
  const ladderBusy = () => state.running && ((isMines() && cfg.mStrat === 'spam' && state.spam.spent > 0) || (recView() && state.wager.ladder.spent > 0));
  function startStop() {
    if (state.running && ladderBusy() && !state.stopAfterLadder) {
      state.stopAfterLadder = true;
      log('Stopping after this ladder (tap STOP again to stop now)', 'warn');
      render();
      return;
    }
    if (state.running) { stop(state.stopAfterLadder ? 'by user (right away)' : 'by user'); return; }
    keepAliveAudio(true); // must start inside the tap
    run();
  }
  $('btn').addEventListener('click', startStop);
  $('lstart').addEventListener('click', startStop);
  function setLiveBet(v) {
    cfg.mBaseBet = Math.max(MIN_BET, Math.round(v));
    setField('mBaseBet', 'number', cfg.mBaseBet);
    saveCfg();
    render(); // used from the next game
  }
  $('lhalf').addEventListener('click', () => setLiveBet(cfg.mBaseBet / 2));
  $('ldbl').addEventListener('click', () => setLiveBet(Math.max(1, cfg.mBaseBet) * 2));

  $('seed').addEventListener('click', () => {
    if (state.seedPending || state.seedBusy) return;
    if (state.running) { state.seedPending = true; renderSeedButton(); } // changed between bets
    else changeSeed();
  });

  const liveMax = () => clamp(Math.floor(cfg.mLiveMax) || 8, 1, TILES - minesN());

  $('grid').addEventListener('click', (e) => {
    const el = e.target.closest('.dab-tile2');
    if (recView()) return; // recovery ladder picks its own tiles
    if (el && cfg.mStrat === 'live') { // Live-Cooking: add tiles with score 6+, up to the max; anything else is ignored
      const i = +el.dataset.t;
      if (cfg.mLive.includes(i)) cfg.mLive = cfg.mLive.filter((t) => t !== i); // tap a chosen tile again: unpick it
      else if (heat.since[i] < LIVE_MIN_SCORE || cfg.mLive.length >= liveMax()) return;
      else cfg.mLive = [...cfg.mLive, i].sort((a, b) => a - b);
      saveCfg();
      renderGrid();
      return;
    }
    if (!el || !usesPick() || cfg.mPick !== 'manual') return;
    const i = +el.dataset.t;
    const set = new Set(cfg.mSelected);
    if (set.has(i)) set.delete(i);
    else if (set.size < TILES - minesN()) set.add(i);
    cfg.mSelected = [...set].sort((a, b) => a - b);
    saveCfg();
    state.lastPicks = [];
    renderGrid();
  });

  $('mclear').addEventListener('click', () => {
    if (state.running) stop('selection cleared'); // stop first, then clear
    if (cfg.mStrat === 'live') cfg.mLive = []; else cfg.mSelected = [];
    saveCfg();
    state.lastPicks = [];
    renderGrid();
    if (!state.running) log('Selection cleared', 'info');
  });

  function switchGame(game, why) {
    if (state.running || game === cfg.game) return;
    saveSess();
    cfg.game = game;
    saveCfg();
    // graph, stats and CSV are shared: nothing to swap
    $('sname').value = cfg[NK()] || '';
    renderSaved();
    renderRules();
    updateVisibility();
    updateConversions();
    renderGrid();
    render();
    if (why) log(`Switched to ${gameName(game)} (${why})`, 'info');
  }
  $('tabs').addEventListener('click', (e) => { const g = e.target.dataset && e.target.dataset.game; if (g) switchGame(g); });

  // Follow the Stake page: open Mines → Mines tab, open Dice → Dice tab.
  let lastPath = '';
  setInterval(() => {
    if (location.pathname === lastPath) return;
    lastPath = location.pathname;
    for (const g of GAME_IDS) if (new RegExp(`/${g}(/|$)`).test(lastPath)) { switchGame(g, `${gameName(g)} page`); break; }
  }, 1000);

  $('topup').addEventListener('click', () => {
    cfg.simBalance = round2((state.running && isSim() ? state.simBalance : cfg.simBalance) + TOP_UP);
    if (state.running && isSim()) state.simBalance = round2(state.simBalance + TOP_UP);
    saveCfg();
    setField('simBalance', 'number', cfg.simBalance);
    log('Top up +' + idr(TOP_UP), 'info');
    updateBalanceBox();
  });

  $('target').addEventListener('input', () => syncFrom('target'));
  $('chance').addEventListener('input', () => syncFrom('chance'));
  $('condition').addEventListener('change', () => syncFrom('condition'));
  $('baseBet').addEventListener('input', updateConversions);
  $('wagerBet').addEventListener('input', updateConversions);

  // Settings apply straight away, also during a run (from the next bet).
  panel.addEventListener('change', (e) => {
    const id = e.target.id || '';
    if (!id.startsWith('dab-') || ['dab-saved', 'dab-sname', 'dab-impfile', 'dab-imptext'].includes(id)) return;
    const prev = { strategy: cfg.strategy, baseBet: cfg.baseBet, speed: cfg.speed, currency: cfg.currency,
      onWin: cfg.onWin, onLoss: cfg.onLoss, chance: cfg.chance, condition: cfg.condition };
    const prevMode = cfg.mode;
    readForm();
    if (cfg.mode !== prevMode) { // keep the old mode's amounts, bring back the new mode's
      cfg[amtKey(prevMode)] = amountsNow();
      Object.assign(cfg, cfg[amtKey(cfg.mode)] || {});
      writeForm();
      $('camt').value = cfg.cAmount;
      log(`${cfg.mode === 'real' ? 'Real' : 'Simulation'}: using its own bet amounts and limits`, 'info');
    }
    saveCfg();
    updateVisibility();
    if (/^dab-m(Pick|HeatN|Mines)/.test(id)) { state.lastPicks = []; renderGrid(); }
    if (state.running && isMines() && (id === 'dab-mBaseBet' || id === 'dab-mStrat' || id === 'dab-mMines')) {
      restartProgression(); renderGrid();
      log(id === 'dab-mStrat' ? `Changed to ${mStratLabel()}: starting fresh` : `Changed: restart from base ${idr(cfg.mBaseBet)}`, 'info');
    }
    if (id === 'dab-mStrat') renderGrid();
    if (id === 'dab-mLiveMax') { cfg.mLive = cfg.mLive.slice(0, liveMax()); saveCfg(); renderGrid(); }
    if (id === 'dab-maxBets') state.limited = cfg.maxBets > 0;

    if (cfg.currency !== prev.currency) { state.balance = null; refreshRate(); refreshBalance(); }

    if (state.running) {
      const problem = validate();
      if (problem) { stop(problem); return; }
      if (cfg.strategy !== prev.strategy || cfg.baseBet !== prev.baseBet) {
        restartProgression();
        log(isWager() ? 'Changed: starting in wager mode' : `Changed: restart at step 1, base ${idr(cfg.baseBet)}`, 'info');
      } else if (isStake() && (cfg.chance !== prev.chance || cfg.condition !== prev.condition)) {
        state.stake.chance = cfg.chance; state.stake.cond = cfg.condition;
      }
      if (cfg.speed !== prev.speed || cfg.strategy !== prev.strategy || cfg.onWin !== prev.onWin || cfg.onLoss !== prev.onLoss) {
        if (cfg.strategy === 'custom' && cfg.speed === 'max' && !canMax()) log('Max speed needs a fixed bet: running at Normal', 'warn');
        ensureWorkers();
      }
    }
    updateConversions();
    render();
  });

  $('reset').addEventListener('click', () => {
    if (ladderBusy()) {
      if (!state.resetAfterLadder) { state.resetAfterLadder = true; log('Reset after this ladder finishes', 'info'); render(); }
      return;
    }
    doReset();
  });
  function doReset() {
    sess = NEW_SESSION();
    for (const g of GAME_IDS) sessions[g] = sess;
    maxBetAll = 0; GM_setValue('maxBetAll', 0);
    sharedExports.length = 0; // same list for every game
    expDirty = true; saveExports(true);
    if (isMines()) resetHeat();
    saveSess();
    graphHover = null;
    log('Graph, records and stats reset', 'info');
    render();
  }

  $('export').addEventListener('click', async () => {
    await fetchBetNumbers();
    const head = ['bet', 'time', 'mode', 'strategy', 'roll', 'target', 'bet_idr', 'payout', 'profit_idr', 'running_profit_idr', 'stake_bet_id', 'mines_or_result', 'game'];
    const cell = (v) => (typeof v === 'string' && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = [head.join(','), ...exportRows.map((r) => r.map(cell).join(','))];
    lines.push('', 'summary,value',
      `bets,${sess.bets}`, `wins,${sess.wins}`, `losses,${sess.losses}`, `wagered_idr,${sess.wagered}`,
      `profit_idr,${sess.profit}`, `longest_win_streak,${sess.maxWin}`, `longest_lose_streak,${sess.maxLose}`,
      `highest_profit_idr,${sess.peak}`, `lowest_loss_idr,${sess.trough}`);
    if (exportRows.length < sess.bets) lines.push(`note,"Only the last ${exportRows.length} of ${sess.bets} bets are listed"`);
    const d = new Date(), pad = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}`;
    download(`Originals Elevated session ${stamp}.csv`, lines.join('\n'), 'text/csv');
    log(`Exported ${num(exportRows.length, 0)} bets`, 'info');
  });

  $('chatlearn').addEventListener('click', () => {
    chatTpl = null; GM_setValue('chatTpl', null);
    log('Chat room forgotten: send one message by hand in the Indonesian chat room', 'warn');
    renderChatInfo();
  });
  renderChatInfo();
  EARLY.handler = (d, v, sk) => { learnChat(d, v, sk); learnCrash(d, v, sk); };
  for (const f of EARLY.frames.splice(0)) EARLY.handler(f[0], f[1], f[2]);
  EARLY.onMsg = onLiveMsg;

  // Crash Manual controls
  $('camt').value = cfg.cAmount; $('cauto').value = cfg.cAuto;
  const readCrashInputs = () => {
    cfg.cAmount = Math.max(0, parseFloat(String($('camt').value).replace(',', '.')) || 0);
    cfg.cAuto = Math.max(0, parseFloat(String($('cauto').value).replace(',', '.')) || 0);
    if (cfg.cAuto > 0 && cfg.cAuto < 1.01) cfg.cAuto = 1.01;
    saveCfg(); renderCrash();
  };
  $('camt').addEventListener('change', readCrashInputs);
  $('cauto').addEventListener('change', readCrashInputs);
  $('chalf').addEventListener('click', () => { $('camt').value = round2((Number(cfg.cAmount) || 0) / 2); readCrashInputs(); });
  $('cdbl').addEventListener('click', () => { $('camt').value = round2((Number(cfg.cAmount) || 0) * 2); readCrashInputs(); });
  $('cbtn').addEventListener('click', () => {
    readCrashInputs();
    const L = CR.live;
    const out = L && (L.cashedAt || L.autoPassed);
    if (L && !L.settled && !out && CR.phase === 'running') return manualCashout();
    if (L && !L.settled && !out) return; // already in for the next round
    if (CR.want) { CR.want = null; return renderCrash(); } // cancel the waiting bet
    if (!isSim() && !crashTpl) return log('Place one Crash bet by hand on Stake first, so the script can learn it', 'warn');
    manualPlace(); // sent now if Stake is taking bets, otherwise at the next countdown
  });

  // --- Minimized panel = small round button you can drag anywhere; tap opens the panel ---
  const bubble = document.createElement('div');
  bubble.id = 'dab-bubble';
  bubble.textContent = 'OE';
  bubble.title = 'Originals Elevated: tap to open, drag to move';
  document.body.appendChild(bubble);
  function placeBubble(left, top) {
    const sz = bubble.offsetWidth || 52;
    left = Math.max(4, Math.min(left, window.innerWidth - sz - 4));
    top = Math.max(4, Math.min(top, window.innerHeight - sz - 4));
    Object.assign(bubble.style, { left: left + 'px', top: top + 'px' });
  }
  function updateBubble() {
    bubble.classList.toggle('run', state.running);
    bubble.classList.toggle('pos', sess.profit > 0);
    bubble.classList.toggle('neg', sess.profit < 0);
  }
  function toggleMin() {
    const min = !panel.classList.contains('min');
    const hr = $('head').getBoundingClientRect(); // measure before the panel hides
    panel.classList.toggle('min', min);
    $('toggle').textContent = min ? '+' : '–';
    panel.style.display = min ? 'none' : '';
    bubble.classList.toggle('show', min);
    if (min) {
      const bp = GM_getValue('bubblePos', null);
      if (bp) placeBubble(bp.left, bp.top);
      else placeBubble(hr.right - 58, hr.top);
      updateBubble();
    } else drawGraph();
  }
  let bdrag = null;
  bubble.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    const r = bubble.getBoundingClientRect();
    bdrag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, moved: false };
    bubble.setPointerCapture(e.pointerId);
  });
  bubble.addEventListener('pointermove', (e) => {
    if (!bdrag || e.pointerId !== bdrag.id) return;
    const dx = e.clientX - bdrag.sx, dy = e.clientY - bdrag.sy;
    if (!bdrag.moved && Math.hypot(dx, dy) < 6) return;
    bdrag.moved = true;
    placeBubble(bdrag.left + dx, bdrag.top + dy);
    e.preventDefault();
  });
  bubble.addEventListener('pointerup', (e) => {
    if (!bdrag || e.pointerId !== bdrag.id) return;
    const moved = bdrag.moved;
    bdrag = null;
    if (moved) { const r = bubble.getBoundingClientRect(); GM_setValue('bubblePos', { left: r.left, top: r.top }); }
    else toggleMin();
  });
  bubble.addEventListener('pointercancel', () => { bdrag = null; });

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
    if (bubble.classList.contains('show')) { const r = bubble.getBoundingClientRect(); placeBubble(r.left, r.top); }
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

  state.stake = newStakeState();
  state.mstake = newMStake();
  writeForm();
  renderGrid();
  render();
  log(`Ready (${isSim() ? 'simulation' : 'real'} mode). Amounts are in IDR.`, 'info');
  refreshBalance();
  refreshRate();
  setInterval(() => { if (!document.hidden) refreshBalance(); }, 5000);
  } // main
})();
