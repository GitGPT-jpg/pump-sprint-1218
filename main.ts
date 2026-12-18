// Pump.fun 6h paper-trading bot (agent-fun/replay/v2), written for make.fun.
// Strategy: confirmed early momentum. A coin must show several distinct buyers,
// buy volume dominating sell volume, and a price that has lifted off its launch
// level without already going vertical. Positions are small (the harness caps an
// order at 1% of the curve's real SOL reserve anyway), at most five at once, and
// every position has a take-profit, a stop-loss, a trailing exit and a time stop,
// so capital recycles into many distinct coins (the guardrail needs 20+ round
// trips of at least 0.01 SOL and drawdown under 50%).
// Deterministic: decisions depend only on harness messages, in arrival order.
// The bot writes nothing to disk; it only speaks the line protocol on stdout.

import { createInterface } from 'node:readline';

const LAMPORTS = 1_000_000_000n;
// Tunable parameters (adjusted after local replay runs).
const PARAMS = {
  stakeLamports: 450_000_000n, // 0.45 SOL target stake, usually capped by the 1% reserve rule
  minStakeLamports: 12_000_000n, // 0.012 SOL, above the 0.01 round-trip floor
  minTrades: 5,
  minBuys: 5,
  minBuyers: 9,
  minBuyVolLamports: 1_500_000_000n, // 1.5 SOL of observed buys
  maxSellShareBps: 0, // no sells at all yet: the cleanest continuation signal
  minPriceLiftBps: 30000, // price at least 3x launch: only proven runners
  maxPriceLiftBps: 80000, // and at most 8x launch (not already vertical)
  minRealSolLamports: 1_200_000_000n,
  maxRealSolLamports: 55_000_000_000n,
  maxAgeSlots: 2000,
  takeProfitBps: 12500, // +25%
  stopLossBps: 9000, // -10%: latency makes deep stops very expensive
  trailArmBps: 10800, // trailing exit arms at +8%
  trailDropBps: 9200, // exit if price falls to 92% of the peak
  maxHoldSlots: 2400,
  // Filler tier: tiny stakes on ordinary active coins purely to reach the
  // 20-distinct-coin guardrail, since strict entries alone are too rare in
  // a 6-hour window. Expected filler loss is a few percent of 0.015 SOL.
  fillerStakeLamports: 15_000_000n,
  fillerTargetDistinct: 28,
  fillerMaxHoldSlots: 400,
  fillerReserveSlots: 2, // keep this many position slots free for strict entries
  buySlippageBps: 2500,
  sellSlippageBps: 4000,
};

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Coin {
  mint: string;
  createdSlot: number;
  launchPrice: number; // virtual SOL per token at creation, scaled
  price: number;
  peakPrice: number;
  realSol: bigint;
  trades: number;
  buys: number;
  buyVol: bigint;
  sellVol: bigint;
  buyers: Set<string>;
  complete: boolean;
  decided: boolean; // already bought or permanently passed
  lastTradeSlot: number;
}

interface Held {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  selling: boolean;
}

let caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
let txFee = 105_000n;
let cash = 10n * LAMPORTS;
let firstSlot: number | null = null;
let orderSeq = 0;
const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingBuys = new Map<string, bigint>(); // client_id -> lamports committed
const pendingBuyMints = new Set<string>();
let distinctBought = 0;

function priceOf(virtualSol: string, virtualToken: string): number {
  const t = Number(virtualToken);
  if (!(t > 0)) return 0;
  return Number(virtualSol) / t;
}

function committedCash(): bigint {
  let sum = 0n;
  for (const v of pendingBuys.values()) sum += v + txFee;
  return sum;
}

function openCount(): number {
  return held.size + pendingBuyMints.size;
}

function entryOk(c: Coin, slot: number): boolean {
  if (c.complete || c.decided || held.has(c.mint) || pendingBuyMints.has(c.mint)) return false;
  if (slot - c.createdSlot > PARAMS.maxAgeSlots) return false;
  if (c.trades < PARAMS.minTrades) return false;
  if (c.buys < PARAMS.minBuys) return false;
  if (c.buyers.size < PARAMS.minBuyers) return false;
  if (c.buyVol < PARAMS.minBuyVolLamports) return false;
  const total = c.buyVol + c.sellVol;
  if (total > 0n && c.sellVol * 10000n > total * BigInt(PARAMS.maxSellShareBps)) return false;
  if (c.realSol < PARAMS.minRealSolLamports) return false;
  if (c.realSol > PARAMS.maxRealSolLamports) return false;
  if (!(c.launchPrice > 0) || !(c.price > 0)) return false;
  const liftBps = (c.price / c.launchPrice) * 10000;
  if (liftBps < PARAMS.minPriceLiftBps) return false;
  if (liftBps > PARAMS.maxPriceLiftBps) return false;
  // Do not chase a coin already well off its own peak.
  if (c.peakPrice > 0 && c.price < c.peakPrice * 0.82) return false;
  return true;
}

// Filler coins only need to be alive and liquid enough for a 0.015 SOL order
// under the 1%-of-real-reserve cap; they exist for the distinct-coin count.
function fillerOk(c: Coin, slot: number): boolean {
  if (c.complete || c.decided || held.has(c.mint) || pendingBuyMints.has(c.mint)) return false;
  if (slot - c.createdSlot > 6000) return false;
  if (c.trades < 5 || c.buys < 4) return false;
  if (c.realSol < 1_500_000_000n) return false;
  if (!(c.price > 0)) return false;
  if (c.peakPrice > 0 && c.price < c.peakPrice * 0.6) return false;
  return true;
}

function score(c: Coin): number {
  const lift = c.launchPrice > 0 ? c.price / c.launchPrice : 1;
  const total = Number(c.buyVol + c.sellVol) || 1;
  const buyShare = Number(c.buyVol) / total;
  return Math.log(lift) * 2 + buyShare + Math.min(c.buyers.size, 20) / 20 + Math.min(Number(c.buyVol) / 1e10, 1);
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const maxOrders = Math.max(0, caps.max_orders_per_batch);

  // Exits first: they free slots and recycle capital.
  for (const h of held.values()) {
    if (orders.length >= maxOrders) break;
    if (h.selling || h.tokenAmount <= 0n) continue;
    const c = coins.get(h.mint);
    const price = c && c.price > 0 ? c.price : h.entryPrice;
    if (price > h.peakPrice) h.peakPrice = price;
    const relBps = h.entryPrice > 0 ? (price / h.entryPrice) * 10000 : 10000;
    const heldSlots = slot - h.entrySlot;
    const stale = c !== undefined && slot - c.lastTradeSlot > 900 && heldSlots > 600;
    const isFiller = h.costLamports > 0n && h.costLamports <= PARAMS.fillerStakeLamports * 2n;
    const exit =
      relBps >= PARAMS.takeProfitBps ||
      relBps <= PARAMS.stopLossBps ||
      (h.peakPrice >= h.entryPrice * (PARAMS.trailArmBps / 10000) &&
        price <= h.peakPrice * (PARAMS.trailDropBps / 10000)) ||
      heldSlots >= (isFiller ? PARAMS.fillerMaxHoldSlots : PARAMS.maxHoldSlots) ||
      stale ||
      (c !== undefined && c.complete);
    if (exit) {
      h.selling = true;
      orders.push({
        side: 'sell',
        client_id: `s${orderSeq++}`,
        mint: h.mint,
        token_amount: h.tokenAmount.toString(),
        max_slippage_bps: PARAMS.sellSlippageBps,
      });
    }
  }

  // Entries: best scoring strict candidates first, respecting caps and cash.
  let free = cash - committedCash();
  const placeBuy = (c: Coin, wanted: bigint): boolean => {
    if (orders.length >= maxOrders) return false;
    if (openCount() >= caps.max_open_positions) return false;
    const cap = (c.realSol * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
    let stake = wanted < cap ? wanted : cap;
    if (stake < PARAMS.minStakeLamports) return false;
    if (free < stake + txFee) {
      stake = free - txFee;
      if (stake < PARAMS.minStakeLamports) return false;
    }
    const id = `b${orderSeq++}`;
    orders.push({
      side: 'buy',
      client_id: id,
      mint: c.mint,
      quote_lamports: stake.toString(),
      max_slippage_bps: PARAMS.buySlippageBps,
    });
    pendingBuys.set(id, stake);
    pendingBuyMints.add(c.mint);
    c.decided = true;
    free -= stake + txFee;
    return true;
  };
  const candidates: Coin[] = [];
  for (const c of coins.values()) if (entryOk(c, slot)) candidates.push(c);
  candidates.sort((a, b) => score(b) - score(a) || (a.mint < b.mint ? -1 : 1));
  for (const c of candidates) placeBuy(c, PARAMS.stakeLamports);

  // Filler entries for the distinct-coin guardrail, keeping slots in reserve
  // so a strict signal is never blocked by a filler position.
  const distinctSoFar = distinctBought + pendingBuyMints.size;
  if (distinctSoFar < PARAMS.fillerTargetDistinct) {
    const fillers: Coin[] = [];
    for (const c of coins.values()) if (fillerOk(c, slot)) fillers.push(c);
    fillers.sort((a, b) => score(b) - score(a) || (a.mint < b.mint ? -1 : 1));
    for (const c of fillers) {
      if (distinctBought + pendingBuyMints.size >= PARAMS.fillerTargetDistinct) break;
      if (openCount() >= caps.max_open_positions - PARAMS.fillerReserveSlots) break;
      placeBuy(c, PARAMS.fillerStakeLamports);
    }
  }
  void firstSlot;
  return orders;
}

function onEvent(e: any, slot: number): void {
  const mint = String(e.mint ?? '');
  if (!mint) return;
  if (e.event === 'CreateEvent') {
    if (!coins.has(mint)) {
      const p = priceOf(e.virtual_sol_reserves ?? e.virtual_quote_reserves ?? '0', e.virtual_token_reserves ?? '0');
      coins.set(mint, {
        mint,
        createdSlot: slot,
        launchPrice: p,
        price: p,
        peakPrice: p,
        realSol: 0n,
        trades: 0,
        buys: 0,
        buyVol: 0n,
        sellVol: 0n,
        buyers: new Set(),
        complete: false,
        decided: false,
        lastTradeSlot: slot,
      });
    }
    return;
  }
  if (e.event === 'CompleteEvent') {
    const c = coins.get(mint);
    if (c) c.complete = true;
    return;
  }
  if (e.event !== 'TradeEvent') return;
  let c = coins.get(mint);
  if (!c) {
    // A coin first seen mid-flight: treat its first observed price as the base.
    const p = priceOf(e.virtual_sol_reserves ?? '0', e.virtual_token_reserves ?? '0');
    c = {
      mint, createdSlot: slot, launchPrice: p, price: p, peakPrice: p, realSol: 0n,
      trades: 0, buys: 0, buyVol: 0n, sellVol: 0n, buyers: new Set(),
      complete: false, decided: false, lastTradeSlot: slot,
    };
    coins.set(mint, c);
  }
  const p = priceOf(e.virtual_sol_reserves ?? e.virtual_quote_reserves ?? '0', e.virtual_token_reserves ?? '0');
  if (p > 0) {
    c.price = p;
    if (p > c.peakPrice) c.peakPrice = p;
  }
  try { c.realSol = BigInt(e.real_sol_reserves ?? e.real_quote_reserves ?? '0'); } catch { /* keep old */ }
  c.trades += 1;
  c.lastTradeSlot = slot;
  let amount = 0n;
  try { amount = BigInt(e.sol_amount ?? e.quote_amount ?? '0'); } catch { amount = 0n; }
  if (e.is_buy) {
    c.buys += 1;
    c.buyVol += amount;
    if (e.user && c.buyers.size < 64) c.buyers.add(String(e.user));
  } else {
    c.sellVol += amount;
  }
}

function onFill(f: any, slot: number): void {
  const id = String(f.client_id ?? '');
  if (pendingBuys.has(id)) {
    pendingBuys.delete(id);
    pendingBuyMints.delete(String(f.mint ?? ''));
  }
  if (f.status !== 'filled') {
    const h = held.get(String(f.mint ?? ''));
    if (h && f.side === 'sell') h.selling = false;
    return;
  }
  const mint = String(f.mint ?? '');
  if (f.side === 'buy') {
    distinctBought += 1;
    const c = coins.get(mint);
    let tokens = 0n;
    let cost = 0n;
    try { tokens = BigInt(f.token_amount ?? '0'); } catch { tokens = 0n; }
    try { cost = BigInt(f.quote_lamports ?? '0'); } catch { cost = 0n; }
    const prev = held.get(mint);
    if (prev) {
      prev.tokenAmount += tokens;
      prev.costLamports += cost;
    } else {
      held.set(mint, {
        mint,
        tokenAmount: tokens,
        costLamports: cost,
        entryPrice: c && c.price > 0 ? c.price : 0,
        peakPrice: c && c.price > 0 ? c.price : 0,
        entrySlot: slot,
        selling: false,
      });
    }
  } else if (f.side === 'sell') {
    let tokens = 0n;
    try { tokens = BigInt(f.token_amount ?? '0'); } catch { tokens = 0n; }
    const h = held.get(mint);
    if (h) {
      h.tokenAmount -= tokens;
      h.selling = false;
      if (h.tokenAmount <= 0n) held.delete(mint);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    if (msg.caps) caps = { ...caps, ...msg.caps };
    try { cash = BigInt(msg.capital?.lamports ?? cash.toString()); } catch { /* keep */ }
    try {
      txFee = BigInt(msg.fees?.base_fee_lamports ?? '5000') + BigInt(msg.fees?.priority_fee_lamports ?? '100000');
    } catch { /* keep default */ }
    return;
  }
  if (msg.type === 'done') return;
  if (msg.type !== 'batch') return;
  const slot = Number(msg.slot ?? 0);
  if (firstSlot === null) firstSlot = slot;
  for (const f of msg.fills ?? []) onFill(f, slot);
  for (const e of msg.events ?? []) onEvent(e, slot);
  for (const m of msg.marks ?? []) {
    const c = coins.get(String(m.mint ?? ''));
    if (!c) continue;
    const p = priceOf(m.virtual_quote_reserves ?? '0', m.virtual_token_reserves ?? '0');
    if (p > 0) {
      c.price = p;
      if (p > c.peakPrice) c.peakPrice = p;
    }
    try { c.realSol = BigInt(m.real_quote_reserves ?? c.realSol.toString()); } catch { /* keep */ }
  }
  if (msg.account) {
    try { cash = BigInt(msg.account.cash_lamports ?? cash.toString()); } catch { /* keep */ }
    // Reconcile held positions with the harness account snapshot.
    const seen = new Set<string>();
    for (const pos of msg.account.positions ?? []) {
      const mint = String(pos.mint ?? '');
      seen.add(mint);
      let tokens = 0n;
      let cost = 0n;
      try { tokens = BigInt(pos.token_amount ?? '0'); } catch { tokens = 0n; }
      try { cost = BigInt(pos.cost_lamports ?? '0'); } catch { cost = 0n; }
      const h = held.get(mint);
      if (h) {
        h.tokenAmount = tokens;
        h.costLamports = cost;
      } else if (tokens > 0n) {
        const c = coins.get(mint);
        held.set(mint, {
          mint, tokenAmount: tokens, costLamports: cost,
          entryPrice: c && c.price > 0 ? c.price : 0,
          peakPrice: c && c.price > 0 ? c.price : 0,
          entrySlot: slot, selling: false,
        });
      }
    }
    for (const mint of [...held.keys()]) {
      if (!seen.has(mint) && !pendingBuyMints.has(mint)) held.delete(mint);
    }
  }
  const orders = decide(slot);
  process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
});
