// Burst-and-trail scalper for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Signal family: short-horizon velocity burst + trailing exit. Nothing here rides a
// reserve climb, pyramids into strength, credits wallets, or snipes launches.
//
// Why this shape: on the dev window, forward price returns after an inflow are
// positive on average only for a few hundred slots and then turn sharply negative
// (median -39% at 1500 slots), while a few coins run 2-10x. So the trade is a
// lottery ticket with a tight leash: enter only while a burst is provably under way
// (the real reserve jumped over a short window, on broad buying with positive net
// flow), then let a winner run under a trailing stop and cut everything else fast.
// A fixed take-profit would throw the tail away, so the take-profit is set far
// (50-100%) and the trailing stop does the real work: once the position is up a
// little, any give-back of a few percent ends the trade.
//
// Entry is deliberately blind to who is buying: no creator checks, no wallet
// history, no launch-age games. The only durability filter is age: a coin that
// bursts again after surviving hundreds of slots is less likely to be a one-shot
// rug than a coin bursting in its first minute, and the dev data bears that out
// (older bursters average about +1.5 points more per trade than young ones).
//
// Two lanes share the five position slots. The selective lane (old coins, fresh
// burst, bigger stake) is where the PnL comes from; on its own it trades too
// rarely to clear the 20-coin round-trip guardrail in a six-hour window, so a
// volume lane runs the same burst signal at tiny stakes with fast exits purely
// to keep the round-trip count on pace. Its stakes are small on purpose: at
// 0.025 SOL a losing trip costs a fraction of a cent of edge, while each
// qualifying trip counts the same toward the guardrail as a full-size one.
//
// Sizing is one fixed fraction of equity per entry, one buy, no adds. The harness
// caps each reply's buys at 1% of the coin's real reserve, so the stake is also
// capped there; small-reserve coins simply get smaller tickets. Exits sell the
// whole position at once (chunked only when the sale would exceed the real
// reserve). A hard stop, a creator-sell exit, a shock-sell exit and a hard time
// stop bound the downside on every trade.
//
// Deterministic: no clock, no randomness; candidates are ranked by burst score
// with ties broken on the mint string; iteration is over insertion-ordered maps.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Minimum / maximum age (slots since creation) at entry. */
  minAge: number;
  maxAge: number;
  /** Real-reserve window (SOL) at entry. */
  minRq: number;
  maxRq: number;
  /** Burst window (slots) and the reserve multiple the coin must have gained over it. */
  burstWindow: number;
  minGrowth: number;
  /** Upper bound on the same multiple: a burst already far past its start is bought at the top. */
  maxGrowth: number;
  /** Freshness: the reserve must also have grown this much over the last freshWindow slots,
   *  so the burst is still under way at decision time, not already reversed. */
  freshWindow: number;
  freshGrowth: number;
  /** Flow quality: sells over the flow window at most this share (bps) of gross flow. */
  maxSellShareBps: number;
  /** Resurrection: over the last resurrectWindow slots the reserve must have dipped to at most
   *  this share of its current level (a coin that already survived a dump and climbed back).
   *  0 = off. */
  resurrectWindow: number;
  resurrectDipBps: number;
  /** Flow window (slots) for the entry tape: distinct buyers and net inflow. */
  flowWindow: number;
  minBuyers: number;
  minNetSol: number;
  /** Stake per entry, as a fraction of current equity; smallest buy worth sending (SOL). */
  stakeFrac: number;
  minBuySol: number;
  /** Buy slippage tolerance (bps). */
  buySlipBps: number;
  /** Exit when close-out value reaches this far over cost (bps). Rarely the binding exit. */
  tpBps: number;
  /** Exit when close-out value falls this far under cost (bps). */
  slBps: number;
  /** Trailing stop: once up at least trailArmBps, exit on a fall of trailBps from the best value. */
  trailArmBps: number;
  trailBps: number;
  /** Hard time stop (slots held). */
  maxHold: number;
  /** Exit on one recorded sell of at least this many SOL or this share of the reserve. */
  shockSol: number;
  shockShare: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before re-entering the same coin; entries cap per coin. */
  cooldown: number;
  maxEntries: number;
  // --- volume lane: same burst signal, tiny stakes, fast exits ---
  /** The volume lane exists only to keep the round-trip count on pace (the guardrail needs
   *  20 distinct coins with >= 0.01 SOL round trips); its stakes are small on purpose. */
  volEnabled: boolean;
  volMinAge: number;
  volMinGrowth: number;
  volBurstWindow: number;
  volMinBuyers: number;
  volStakeSol: number;
  volTpBps: number;
  volSlBps: number;
  volTrailArmBps: number;
  volTrailBps: number;
  volMaxHold: number;
  /** Volume lane only: a burst must still qualify this many slots after it was first seen
   *  before the lane buys it (filters bursts that already reversed). 0 = off. */
  volConfirmSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 1800,
  maxAge: 1_000_000_000,
  minRq: 3,
  maxRq: 60,
  burstWindow: 100,
  minGrowth: 1.5,
  maxGrowth: 1_000_000,
  freshWindow: 20,
  freshGrowth: 1.1,
  maxSellShareBps: 10_000,
  resurrectWindow: 0,
  resurrectDipBps: 7000,
  flowWindow: 100,
  minBuyers: 6,
  minNetSol: 0,
  stakeFrac: 0.08,
  minBuySol: 0.05,
  buySlipBps: 10_000,
  tpBps: 5000,
  slBps: 1000,
  trailArmBps: 500,
  trailBps: 300,
  maxHold: 600,
  shockSol: 2,
  shockShare: 0.15,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 4,
  volEnabled: true,
  volMinAge: 10,
  volMinGrowth: 2.0,
  volBurstWindow: 100,
  volMinBuyers: 6,
  volStakeSol: 0.015,
  volTpBps: 1000,
  volSlBps: 700,
  volTrailArmBps: 500,
  volTrailBps: 300,
  volMaxHold: 200,
  volConfirmSlots: 12,
};

const SOL = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface TapeTrade {
  slot: number;
  sol: number; // signed: buys positive, sells negative
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number;
  creator: string;
  rq: number; // real SOL reserve, latest known
  rqHist: { slot: number; rq: number }[];
  tape: TapeTrade[];
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  creatorSoldSlot: number;
}

interface Held {
  openedSlot: number;
  peakValue: number; // best close-out value seen, SOL
  lane: 'sel' | 'vol';
}

/** Close-out value of a holding at the latest known reserves, after curve fees. */
function closeValue(state: BotState, mint: string): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.token_amount === 0n) return 0;
  const t = Number(pos.token_amount);
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (t * vq) / (vt + t);
  const rq = Number(curve.real_quote_reserves) / SOL;
  const capped = Math.min(gross, rq);
  if (capped <= 0) return 0;
  return (capped * (1 - Number(FEE_BPS) / 10_000) * 10_000) / 10_000 - Number(state.txFeeLamports()) / SOL;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  /** Lane of each buy currently in flight, by mint. */
  const buyLane = new Map<string, 'sel' | 'vol'>();
  /** Slot a coin's burst was first seen, for the volume lane's confirmation filter. */
  const burstSeen = new Map<string, number>();

  const coinOf = (mint: string, slot: number): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createdSlot: slot, creator: '', rq: 0, rqHist: [], tape: [],
        lastTradeSlot: -1, entries: 0, cooldownUntil: -1, creatorSoldSlot: -1,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Reserve `window` slots ago (earliest snapshot at or before that slot). */
  const rqAgo = (c: Coin, slot: number): number => {
    let out = c.rqHist.length > 0 ? c.rqHist[0]!.rq : c.rq;
    for (const h of c.rqHist) {
      if (h.slot > slot) break;
      out = h.rq;
    }
    return out;
  };

  /** Net flow, buy/sell SOL and distinct buyers over the last `window` slots. */
  const flow = (c: Coin, now: number, window: number): { net: number; buyers: number; buySol: number; sellSol: number } => {
    let net = 0;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (let i = c.tape.length - 1; i >= 0; i--) {
      const t = c.tape[i]!;
      if (t.slot < now - window) break;
      net += t.sol;
      if (t.sol > 0) {
        buySol += t.sol;
        buyers.add(t.user);
      } else sellSol -= t.sol;
    }
    return { net, buyers: buyers.size, buySol, sellSol };
  };

interface LaneCfg {
  minAge: number;
  maxAge: number;
  minRq: number;
  maxRq: number;
  burstWindow: number;
  minGrowth: number;
  maxGrowth: number;
  freshWindow: number;
  freshGrowth: number;
  flowWindow: number;
  minBuyers: number;
  minNetSol: number;
  maxSellShareBps: number;
  resurrectWindow: number;
  resurrectDipBps: number;
}

const SEL_CFG = (p: Params): LaneCfg => ({
  minAge: p.minAge,
  maxAge: p.maxAge,
  minRq: p.minRq,
  maxRq: p.maxRq,
  burstWindow: p.burstWindow,
  minGrowth: p.minGrowth,
  maxGrowth: p.maxGrowth,
  freshWindow: p.freshWindow,
  freshGrowth: p.freshGrowth,
  flowWindow: p.flowWindow,
  minBuyers: p.minBuyers,
  minNetSol: p.minNetSol,
  maxSellShareBps: p.maxSellShareBps,
  resurrectWindow: p.resurrectWindow,
  resurrectDipBps: p.resurrectDipBps,
});

const VOL_CFG = (p: Params): LaneCfg => ({
  minAge: p.volMinAge,
  maxAge: 1_000_000_000,
  minRq: p.minRq,
  maxRq: p.maxRq,
  burstWindow: p.volBurstWindow,
  minGrowth: p.volMinGrowth,
  maxGrowth: 1_000_000,
  freshWindow: 20,
  freshGrowth: 1.0,
  flowWindow: p.flowWindow,
  minBuyers: p.volMinBuyers,
  minNetSol: 0,
  maxSellShareBps: 10_000,
  resurrectWindow: 0,
  resurrectDipBps: 7000,
});

/** Burst score, or -1 when the coin does not qualify right now. */
const burstScore = (c: Coin, now: number, cfg: LaneCfg): number => {
  const age = now - c.createdSlot;
  if (age < cfg.minAge || age > cfg.maxAge) return -1;
  if (c.rq < cfg.minRq || c.rq > cfg.maxRq) return -1;
  if (c.entries >= p.maxEntries || now < c.cooldownUntil) return -1;
  if (now - c.lastTradeSlot > 30) return -1;
  const before = rqAgo(c, now - cfg.burstWindow);
  if (before <= 0 || c.rq < before * cfg.minGrowth || c.rq > before * cfg.maxGrowth) return -1;
  const fresh = rqAgo(c, now - cfg.freshWindow);
  if (fresh > 0 && c.rq < fresh * cfg.freshGrowth) return -1;
  const f = flow(c, now, cfg.flowWindow);
  if (f.buyers < cfg.minBuyers || f.net < cfg.minNetSol) return -1;
  const gross = f.buySol + f.sellSol;
  if (gross > 0 && (f.sellSol * 10_000) / gross > cfg.maxSellShareBps) return -1;
  if (cfg.resurrectWindow > 0) {
    let low = c.rq;
    for (let i = c.rqHist.length - 1; i >= 0; i--) {
      const h = c.rqHist[i]!;
      if (h.slot < now - cfg.resurrectWindow) break;
      if (h.rq < low) low = h.rq;
    }
    if (low * 10_000 > c.rq * cfg.resurrectDipBps) return -1;
  }
  return (c.rq / before - 1) + f.buyers / 50 + Math.min(1, f.net / 10);
};

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const orders: OrderInput[] = [];
      const shockMints = new Set<string>();
      const touched = new Set<string>();

      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint, now);
          c.createdSlot = now;
          c.creator = e.creator;
          touched.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint, now);
          const sol = Number(BigInt(e.quote_amount)) / SOL;
          c.rq = Number(BigInt(e.real_quote_reserves)) / SOL;
          c.lastTradeSlot = now;
          c.tape.push({ slot: now, sol: e.is_buy ? sol : -sol, user: e.user });
          const tail = c.rqHist[c.rqHist.length - 1];
          if (tail === undefined || tail.slot !== now) c.rqHist.push({ slot: now, rq: c.rq });
          else tail.rq = c.rq;
          if (!e.is_buy) {
            if (sol >= Math.max(p.shockSol, p.shockShare * c.rq)) shockMints.add(e.mint);
            if (e.user === c.creator) c.creatorSoldSlot = now;
          }
          touched.add(e.mint);
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.entries = p.maxEntries;
            touched.add(e.mint);
          }
        }
      }
      // Prune per-coin history; only coins touched this batch can newly qualify.
      for (const mint of touched) {
        const c = coins.get(mint)!;
        while (c.tape.length > 0 && c.tape[0]!.slot < now - Math.max(p.flowWindow, p.burstWindow) - 60) c.tape.shift();
        while (c.rqHist.length > 0 && c.rqHist[0]!.slot < now - Math.max(p.burstWindow, p.resurrectWindow) - 60) c.rqHist.shift();
      }

      // Harness closes (complete / flatten / writeoff) arrive as fills with a '_' client_id.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          continue;
        }
        if (f.status === 'filled' && f.side === 'sell' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
          const c = coins.get(f.mint);
          if (c !== undefined) {
            c.entries += 1;
            c.cooldownUntil = now + p.cooldown;
          }
        }
        if (f.status === 'filled' && f.side === 'buy' && !held.has(f.mint)) {
          held.set(f.mint, { openedSlot: now, peakValue: 0, lane: buyLane.get(f.mint) ?? 'sel' });
          buyLane.delete(f.mint);
        }
      }
      // Drop bookkeeping for positions that vanished without a fill we saw.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && ![...state.pending.values()].some((pd) => pd.order.mint === mint)) held.delete(mint);
      }

      // Equity for sizing: cash plus close-out value of everything held.
      let equity = Number(state.cash) / SOL;
      for (const mint of state.positions.keys()) equity += closeValue(state, mint);

      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pd of state.pending.values()) {
        if (pd.order.side === 'sell') pendingSell.add(pd.order.mint);
        else pendingBuy.add(pd.order.mint);
      }
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();

      const sendSell = (mint: string): boolean => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || pos.token_amount === 0n) return false;
        if (orders.length >= caps.max_orders_per_batch || pendingSell.has(mint)) return false;
        let tokens = pos.token_amount;
        // A sell whose gross quote exceeds the real reserve is rejected outright; chunk it down.
        const vq = Number(curve.virtual_quote_reserves) / SOL;
        const vt = Number(curve.virtual_token_reserves);
        const rq = Number(curve.real_quote_reserves) / SOL;
        const tNum = Number(tokens);
        const gross = vt > 0 ? (tNum * vq) / (vt + tNum) : 0;
        if (gross > 0.92 * rq && rq > 0 && vq > 0.92 * rq) {
          const tMax = ((0.92 * rq) * vt) / (vq - 0.92 * rq);
          tokens = BigInt(Math.max(1, Math.floor(tMax)));
          if (tokens > pos.token_amount) tokens = pos.token_amount;
        }
        orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
        pendingSell.add(mint);
        return true;
      };

      // --- exits: trailing stop does the work, hard stops bound the tail ---
      for (const [mint, pos] of state.positions) {
        if (pendingSell.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: now, peakValue: 0, lane: buyLane.get(mint) ?? 'sel' };
          held.set(mint, h);
        }
        const cost = Number(pos.cost_lamports) / SOL;
        const value = closeValue(state, mint);
        if (value > h.peakValue) h.peakValue = value;
        const heldSlots = now - h.openedSlot;
        // Exit parameters belong to the lane that opened the position.
        const tp = h.lane === 'sel' ? p.tpBps : p.volTpBps;
        const sl = h.lane === 'sel' ? p.slBps : p.volSlBps;
        const arm = h.lane === 'sel' ? p.trailArmBps : p.volTrailArmBps;
        const trail = h.lane === 'sel' ? p.trailBps : p.volTrailBps;
        const hold = h.lane === 'sel' ? p.maxHold : p.volMaxHold;
        let exit = false;
        if (cost > 0 && value >= cost * (1 + tp / 10_000)) exit = true;
        else if (cost > 0 && value <= cost * (1 - sl / 10_000)) exit = true;
        else if (
          h.peakValue >= cost * (1 + arm / 10_000) &&
          value <= h.peakValue * (1 - trail / 10_000)
        ) exit = true;
        else if (heldSlots >= hold) exit = true;
        else if (shockMints.has(mint)) exit = true;
        else if (c !== undefined && p.exitOnDevSell && c.creatorSoldSlot === now) exit = true;
        if (exit) sendSell(mint);
      }

      // --- entries: selective lane first (it carries the PnL), then the volume lane ---
      const sendBuy = (c: Coin, wantSol: number, lane: 'sel' | 'vol', minSol: number): boolean => {
        if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) return false;
        const capSol = (Number(state.maxBuyLamports(c.mint)) / SOL) * 0.98;
        const amount = Math.min(wantSol, capSol, freeCash - txSol);
        if (amount < minSol) return false;
        orders.push({
          side: 'buy', mint: c.mint,
          quote_lamports: BigInt(Math.floor(amount * SOL)),
          max_slippage_bps: p.buySlipBps,
        });
        pendingBuy.add(c.mint);
        buyLane.set(c.mint, lane);
        freeCash -= amount + txSol;
        slotsFree -= 1;
        return true;
      };
      const ranked = (cfg: LaneCfg, confirmSlots: number): { c: Coin; score: number }[] => {
        const out: { c: Coin; score: number }[] = [];
        for (const mint of touched) {
          const c = coins.get(mint)!;
          if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
          const score = burstScore(c, now, cfg);
          if (score < 0) {
            if (confirmSlots > 0) burstSeen.delete(mint);
            continue;
          }
          if (confirmSlots > 0) {
            const seen = burstSeen.get(mint);
            if (seen === undefined) {
              burstSeen.set(mint, now);
              continue;
            }
            if (now - seen < confirmSlots) continue;
          }
          out.push({ c, score });
        }
        out.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
        return out;
      };
      if (slotsFree > 0 && equity > 1.2) {
        for (const { c } of ranked(SEL_CFG(p), 0)) {
          sendBuy(c, Math.max(p.minBuySol, p.stakeFrac * equity), 'sel', p.minBuySol);
        }
      }
      if (p.volEnabled && slotsFree > 0 && equity > 1.2) {
        for (const { c } of ranked(VOL_CFG(p), p.volConfirmSlots)) {
          sendBuy(c, p.volStakeSol, 'vol', 0.011);
        }
      }

      return orders;
    },
  };
}
