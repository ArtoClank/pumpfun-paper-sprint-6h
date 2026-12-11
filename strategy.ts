// Sprinter: early-entry momentum on pump.fun bonding curves, with pyramiding
// into the reserve cap and a trailing stop.
//
// The idea, in one paragraph (see NOTES.md for the numbers): most pump.fun
// coins run up and then bleed to near zero, so the money is in catching the
// run-up early and leaving on the first real reversal. A coin is bought small
// as soon as it shows real money (real SOL in the curve), a real run-up over
// its create price, continuing net inflow, several distinct buyers, and a
// creator who is not selling. Size is then added batch by batch only while
// the price keeps stepping up — because every reply's buys on one mint are
// capped at 1% of its real SOL reserve, size can only grow as the reserve
// grows, so runners accumulate size exactly while they run and duds stay
// tiny. Exits are fast: take-profit, hard stop, trailing stop, fade, creator
// sell, or a short time limit. Tiny probe round trips keep the guardrail
// (20 coins x 0.01 SOL) on pace.
//
// Pure function of the batches the harness sends: no clock, no randomness,
// no I/O, so the two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SprinterParams {
  /** Real SOL a curve must hold before an entry is allowed. */
  minRealSol: number;
  /** Never buy/add once real SOL passes this (near completion the curve is a cliff). */
  maxRealSol: number;
  /** Price must be at least this far above the create price to enter. */
  minRunup: number;
  /** Net SOL (buys minus sells) over flowWindow slots required to enter. */
  minFlowSol: number;
  /** Distinct non-creator buyers required before entry. */
  minBuyers: number;
  /** Lookback (slots) for the entry flow check. */
  flowWindow: number;
  /** Most SOL the creator may have bought in the create slot. */
  maxCreatorBuySol: number;
  /** First buy of a position (SOL); the 1%-of-reserve cap usually binds first. */
  firstBuySol: number;
  /** Each add-on buy (SOL); the cap usually binds first. */
  addBuySol: number;
  /** Most SOL in one position in total. */
  maxStakeSol: number;
  /** Smallest buy worth sending (tx fees are 105k lamports per order). */
  minBuySol: number;
  /** Add only once the price is this far above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over flowWindow is at least this. */
  addMinFlowSol: number;
  /** Sell when liquidation value reaches cost * (1 + takeProfit). 0 = off. */
  takeProfit: number;
  /** Sell when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once peak value reached cost * (1 + trailArm), sell on a fall of trail from peak. */
  trail: number;
  trailArm: number;
  /** Sell when net SOL over fadeWindow slots falls below -fadeSol. */
  fadeWindow: number;
  fadeSol: number;
  /** Sell at once on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Sell after holding this many slots regardless. */
  maxHoldSlots: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldownSlots: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most momentum positions open at once. */
  maxMainPositions: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlippageBps: number;
  /** Guardrail pacing: the run must end with at least 20 coins at >= 0.01 SOL
   *  round trips. When the bot's own fills or coins lag the pace, it opens
   *  tiny probe round trips until back on pace. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: SprinterParams = {
  minRealSol: 20,
  maxRealSol: 60,
  minRunup: 0.3,
  minFlowSol: 0.1,
  minBuyers: 10,
  flowWindow: 20,
  maxCreatorBuySol: 1,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  maxStakeSol: 0.3,
  minBuySol: 0.005,
  addStep: 0.02,
  addMinFlowSol: 0,
  takeProfit: 0.2,
  stopLoss: 0.15,
  trail: 0.25,
  trailArm: 0.05,
  fadeWindow: 30,
  fadeSol: 1000,
  bigSellSol: 1000,
  maxHoldSlots: 100,
  cooldownSlots: 150,
  maxEntries: 2,
  maxMainPositions: 5,
  maxExposureSol: 2,
  buySlippageBps: 1500,
  targetCoins: 30,
  targetFills: 60,
  paceSeconds: 7200,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CoinBook {
  createdSlot: number | null;
  creator: string | null;
  createPrice: number;
  trades: Trade[];
  buyers: Set<string>;
  entries: number;
  lastExitSlot: number;
  creatorSold: boolean;
  creatorBuySol: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValueSol: number;
}

export function createSprinter(p: SprinterParams = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(p.flowWindow, p.fadeWindow) + 5;

  const bookOf = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: null,
        creator: null,
        createPrice: 0,
        trades: [],
        buyers: new Set(),
        entries: 0,
        lastExitSlot: -1e12,
        creatorSold: false,
        creatorBuySol: 0,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const netFlow = (b: CoinBook, now: number, w: number): number => {
    let net = 0;
    for (let i = b.trades.length - 1; i >= 0; i--) {
      const tr = b.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Entry signal: real money in, price stepping up from create, several buyers, creator holding. */
  const entryOk = (b: CoinBook, realSol: number, price: number): boolean => {
    if (b.createdSlot === null || b.createPrice <= 0) return false;
    if (realSol < p.minRealSol || realSol > p.maxRealSol) return false;
    if (price < b.createPrice * (1 + p.minRunup)) return false;
    if (b.creatorSold) return false;
    if (b.creatorBuySol > p.maxCreatorBuySol) return false;
    if (b.buyers.size < p.minBuyers) return false;
    return true;
  };

  /** Liquidation value of a position (SOL, curve and tx fees deducted). */
  const liquidate = (state: BotState, marks: Map<Pubkey, { virtual_quote_reserves: string; virtual_token_reserves: string }>, mint: Pubkey, tokens: bigint, txSol: number): number => {
    const mk = marks.get(mint);
    const curve = state.curves.get(mint);
    const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
    const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
    if (vt <= 0) return 0;
    const t = Number(tokens);
    return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - txSol;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSells = new Set<Pubkey>();
      const traded = new Set<Pubkey>();

      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookOf(e.mint);
          b.createdSlot = e.slot;
          b.creator = e.creator;
          b.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const b = bookOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          b.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (e.is_buy && e.user !== b.creator) b.buyers.add(e.user);
          if (e.is_buy && e.user === b.creator && e.slot === b.createdSlot) b.creatorBuySol += sol;
          if (!e.is_buy && e.user === b.creator) b.creatorSold = true;
          if (!e.is_buy && sol >= p.bigSellSol) bigSells.add(e.mint);
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          bookOf(e.mint);
        }
      }
      for (const mint of traded) {
        const b = books.get(mint)!;
        let cut = 0;
        while (cut < b.trades.length && b.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) b.trades.splice(0, cut);
      }

      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const pendingSell = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      // The batch's marks, built once and shared by every liquidation value below.
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));

      // 1. Exits first.
      for (const [mint, h] of open) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const b = bookOf(mint);
            if (h.filled) b.lastExitSlot = now;
            else b.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = liquidate(state, marks, mint, pos.token_amount, txSol);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValueSol) h.peakValueSol = value;
        h.lastValueSol = value;
        const b = bookOf(mint);
        let exit = h.exiting;
        if (!exit && p.takeProfit > 0 && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValueSol >= cost * (1 + p.trailArm) && value < h.peakValueSol * (1 - p.trail)) exit = true;
        if (!exit && netFlow(b, now, p.fadeWindow) < -p.fadeSol) exit = true;
        if (!exit && bigSells.has(mint)) exit = true;
        if (!exit && b.creatorSold) exit = true;
        if (!exit && now - h.openedSlot > p.maxHoldSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint) && pendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2. Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3. Entries and pyramid adds.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMainPositions - open.size;
      let exposureSol = 0;
      for (const [mint, h] of open) {
        exposureSol += Math.max(h.investedSol, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const b = books.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = open.get(mint);
        let wantSol: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (b.entries >= p.maxEntries || now - b.lastExitSlot < p.cooldownSlots) continue;
          if (!entryOk(b, realSol, price)) continue;
          if (netFlow(b, now, p.flowWindow) < p.minFlowSol) continue;
          wantSol = p.firstBuySol;
        } else {
          // Pyramid into strength only: price stepped up from the last add and inflow continues.
          if (h.exiting || !h.filled || h.investedSol >= p.maxStakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (netFlow(b, now, p.flowWindow) < p.addMinFlowSol) continue;
          if (realSol > p.maxRealSol) continue;
          wantSol = Math.min(p.addBuySol, p.maxStakeSol - h.investedSol);
        }
        // The 1%-of-real-reserve cap, with a margin for the harness's own-flow shift.
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.95) / LAMPORTS;
        let amount = Math.min(capSol, wantSol, p.maxExposureSol - exposureSol);
        if (amount > freeSol - txSol) amount = freeSol - txSol;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlippageBps });
        freeSol -= amount + txSol;
        exposureSol += amount;
        if (h === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValueSol: 0,
          });
          b.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.investedSol += amount;
          h.lastAddPrice = price;
        }
      }

      // 4. Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / p.paceSeconds);
        const needCoins = ownCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = ownFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minReal = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
            if (freeSol < p.probeSol + 2 * txSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlippageBps });
            probes.set(mint, false);
            freeSol -= p.probeSol + txSol;
          }
        }
      }
      return orders;
    },
  };
}
