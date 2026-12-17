// Second-Wave Ladder — deterministic pump.fun paper-trading bot.
// Protocol: agent-fun/replay/v2 over stdin/stdout. The harness sends a
// `hello`, then one `batch` per slot (events, marks, fills, account);
// the bot answers each batch with `orders` for that slot. No randomness,
// no wall clock, no network: identical batches give identical orders.
//
// Design (top-10-by-net_pnl, paper losses cost nothing, so upside first,
// but earlier sprints showed loose momentum buying bleeds ~10 SOL):
//  - Probe only very young coins already moving hard with broad, buy-led
//    flow and no creator sell. Probe size is the per-order reserve cap.
//  - Add (ladder) only into positions already well in profit with flow
//    still buy-led; never average into a pop that is fading.
//  - Bank partials into strength, trail the rest wide so a runner can
//    reach migration, cut creator-sells and dead momentum fast.
//  - A pacer relaxes the entry bar with minimum-size probes when the
//    count of distinct bought coins falls behind the pace the
//    round-trip guardrail needs, so a quiet window still qualifies.

type U64 = string;

interface Hello {
  type: 'hello';
  seed: U64;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
  };
  latency_slots: number;
  fees: { base_fee_lamports: U64; priority_fee_lamports: U64 };
}

interface ChainEvent {
  event: string;
  mint: string;
  slot: number;
  is_buy?: boolean;
  user?: string;
  creator?: string;
  sol_amount?: U64;
  virtual_sol_reserves?: U64;
  virtual_token_reserves?: U64;
  real_sol_reserves?: U64;
}

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: string;
  quote_lamports: U64;
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: {
    cash_lamports: U64;
    positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
  };
}

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: U64; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: U64; max_slippage_bps: number };

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // six hours at ~400ms per slot
const BUY_SLIPPAGE_BPS = 2_500;
const SELL_SLIPPAGE_BPS = 6_000;

interface Coin {
  mint: string;
  firstSlot: number;
  creator: string | null;
  creatorSold: boolean;
  complete: boolean;
  trades: number;
  lastTradeSlot: number;
  realReserveSol: number;
  virtualSol: number;
  virtualTokens: number;
  samples: { slot: number; price: number }[];
  buyFlow: number; // decayed SOL bought
  sellFlow: number; // decayed SOL sold
  flowSlot: number;
  buyers: Map<string, number>; // user -> last buy slot
}

interface PosMeta {
  firstBuySlot: number;
  lastBuySlot: number;
  peakRatio: number;
  banked60: boolean;
  banked150: boolean;
  guardrail: boolean;
}

class Bot {
  private hello: Hello | null = null;
  private startSlot = -1;
  private slot = -1;
  private cash = 0;
  private coins = new Map<string, Coin>();
  private holdings = new Map<string, { tokens: bigint; costSol: number }>();
  private meta = new Map<string, PosMeta>();
  private pendingBuy = new Map<string, number>(); // mint -> decided slot
  private pendingSell = new Map<string, number>();
  private boughtCoins = new Set<string>();
  private orderSeq = 0;

  onHello(hello: Hello): void {
    this.hello = hello;
    this.cash = Number(BigInt(hello.capital.lamports)) / LAMPORTS;
  }

  private coin(mint: string, slot: number): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, firstSlot: slot, creator: null, creatorSold: false,
        complete: false, trades: 0, lastTradeSlot: slot,
        realReserveSol: 0, virtualSol: 0, virtualTokens: 0,
        samples: [], buyFlow: 0, sellFlow: 0, flowSlot: slot,
        buyers: new Map(),
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private price(c: Coin): number {
    return c.virtualTokens > 0 ? c.virtualSol / c.virtualTokens : 0;
  }

  private sample(c: Coin, slot: number): void {
    const p = this.price(c);
    if (p <= 0) return;
    const last = c.samples[c.samples.length - 1];
    if (!last || last.slot < slot) c.samples.push({ slot, price: p });
    else last.price = p;
    // Keep ~500 slots of history, plus one sample before the cut.
    while (c.samples.length > 2 && c.samples[1].slot < slot - 500) c.samples.shift();
  }

  private momentum(c: Coin, lookback: number): number | null {
    const now = this.price(c);
    if (now <= 0 || c.samples.length === 0) return null;
    const target = this.slot - lookback;
    let base: number | null = null;
    for (const s of c.samples) {
      if (s.slot <= target) base = s.price;
      else break;
    }
    if (base === null || base <= 0) return null;
    return now / base - 1;
  }

  private decayFlow(c: Coin, slot: number): void {
    const dt = slot - c.flowSlot;
    if (dt > 0) {
      const k = Math.exp(-dt / 110);
      c.buyFlow *= k;
      c.sellFlow *= k;
      c.flowSlot = slot;
    }
  }

  private buyShare(c: Coin): number {
    const total = c.buyFlow + c.sellFlow;
    return total > 0 ? c.buyFlow / total : 0;
  }

  private recentBuyers(c: Coin): number {
    let n = 0;
    for (const [user, s] of c.buyers) {
      if (this.slot - s <= 220) n++;
      else c.buyers.delete(user);
    }
    return n;
  }

  private ingest(batch: Batch): void {
    this.slot = batch.slot;
    if (this.startSlot < 0) this.startSlot = batch.slot;
    this.cash = Number(BigInt(batch.account.cash_lamports)) / LAMPORTS;
    this.holdings.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.holdings.set(p.mint, {
          tokens,
          costSol: Number(BigInt(p.cost_lamports)) / LAMPORTS,
        });
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        this.pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          this.boughtCoins.add(f.mint);
          if (!this.meta.has(f.mint)) {
            this.meta.set(f.mint, {
              firstBuySlot: batch.slot, lastBuySlot: batch.slot,
              peakRatio: 1, banked60: false, banked150: false,
              guardrail: Number(BigInt(f.quote_lamports)) / LAMPORTS <= 0.02,
            });
          }
        }
      } else {
        this.pendingSell.delete(f.mint);
      }
    }
    for (const [mint, s] of this.pendingBuy) {
      if (batch.slot - s > 12) this.pendingBuy.delete(mint);
    }
    for (const [mint, s] of this.pendingSell) {
      if (batch.slot - s > 12) this.pendingSell.delete(mint);
    }
    for (const ev of batch.events) {
      const c = this.coin(ev.mint, ev.slot);
      if (ev.event === 'CreateEvent') {
        c.creator = ev.creator ?? ev.user ?? null;
        c.firstSlot = ev.slot;
        if (ev.virtual_sol_reserves) c.virtualSol = Number(BigInt(ev.virtual_sol_reserves)) / LAMPORTS;
        if (ev.virtual_token_reserves) c.virtualTokens = Number(BigInt(ev.virtual_token_reserves));
        this.sample(c, ev.slot);
      } else if (ev.event === 'CompleteEvent') {
        c.complete = true;
      } else if (ev.event === 'TradeEvent') {
        c.trades++;
        c.lastTradeSlot = ev.slot;
        if (ev.creator && !c.creator) c.creator = ev.creator;
        if (ev.virtual_sol_reserves) c.virtualSol = Number(BigInt(ev.virtual_sol_reserves)) / LAMPORTS;
        if (ev.virtual_token_reserves) c.virtualTokens = Number(BigInt(ev.virtual_token_reserves));
        if (ev.real_sol_reserves) c.realReserveSol = Number(BigInt(ev.real_sol_reserves)) / LAMPORTS;
        this.decayFlow(c, ev.slot);
        const sol = ev.sol_amount ? Number(BigInt(ev.sol_amount)) / LAMPORTS : 0;
        if (ev.is_buy) {
          c.buyFlow += sol;
          if (ev.user) c.buyers.set(ev.user, ev.slot);
        } else {
          c.sellFlow += sol;
          if (ev.user && c.creator && ev.user === c.creator) c.creatorSold = true;
        }
        this.sample(c, ev.slot);
      }
    }
    for (const m of batch.marks) {
      const c = this.coin(m.mint, m.slot);
      c.virtualSol = Number(BigInt(m.virtual_quote_reserves)) / LAMPORTS;
      c.virtualTokens = Number(BigInt(m.virtual_token_reserves));
      c.realReserveSol = Number(BigInt(m.real_quote_reserves)) / LAMPORTS;
      this.sample(c, m.slot);
    }
  }

  // Constant-product sell estimate, less ~1.3% curve fees.
  private sellValueSol(c: Coin, tokens: bigint): number {
    const t = Number(tokens);
    if (t <= 0 || c.virtualTokens <= 0) return 0;
    return (c.virtualSol * t) / (c.virtualTokens + t) * 0.987;
  }

  private orderCapSol(c: Coin): number {
    if (!this.hello || c.complete) return 0;
    return c.realReserveSol * this.hello.caps.max_order_bps_of_real_reserve / 10_000;
  }

  private buyOrder(mint: string, sol: number): Order {
    return {
      side: 'buy', client_id: `o${++this.orderSeq}`, mint,
      quote_lamports: String(Math.max(1, Math.floor(sol * LAMPORTS))),
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    };
  }

  private sellOrder(mint: string, tokens: bigint): Order {
    return {
      side: 'sell', client_id: `o${++this.orderSeq}`, mint,
      token_amount: tokens.toString(), max_slippage_bps: SELL_SLIPPAGE_BPS,
    };
  }

  onBatch(batch: Batch): Order[] {
    this.ingest(batch);
    if (!this.hello) return [];
    const orders: Order[] = [];
    const maxOrders = this.hello.caps.max_orders_per_batch;
    const elapsed = this.slot - this.startSlot;
    const pendingBuySol = this.pendingBuy.size * 0.4;
    let freeCash = this.cash - pendingBuySol;

    // ---- exits first: they free slots and cash for entries
    for (const [mint, hold] of this.holdings) {
      if (orders.length >= maxOrders) break;
      if (this.pendingSell.has(mint)) continue;
      const c = this.coins.get(mint);
      const meta = this.meta.get(mint);
      if (!c || !meta || hold.costSol <= 0) continue;
      const value = this.sellValueSol(c, hold.tokens);
      const ratio = value / hold.costSol;
      if (ratio > meta.peakRatio) meta.peakRatio = ratio;
      const mom = this.momentum(c, 40);
      const held = this.slot - meta.firstBuySlot;
      let sellTokens: bigint | null = null;
      if (c.creatorSold || c.complete) sellTokens = hold.tokens;
      else if (ratio <= 0.5) sellTokens = hold.tokens; // hard stop -50%
      else if (mom !== null && mom <= -0.6 && ratio < 1.25) sellTokens = hold.tokens;
      else if (meta.peakRatio >= 1.3 && ratio <= meta.peakRatio * 0.5) sellTokens = hold.tokens;
      else if (!meta.banked60 && ratio >= 1.6) {
        sellTokens = hold.tokens * 35n / 100n;
        meta.banked60 = true;
      } else if (!meta.banked150 && ratio >= 2.5) {
        sellTokens = hold.tokens / 2n;
        meta.banked150 = true;
      } else if (meta.guardrail && held > 2_600) sellTokens = hold.tokens;
      else if (held > 6_000 && ratio < 1.1) sellTokens = hold.tokens;
      else if (elapsed > WINDOW_SLOTS - 600 && ratio < 1.5) sellTokens = hold.tokens;
      if (sellTokens !== null && sellTokens > 0n) {
        orders.push(this.sellOrder(mint, sellTokens));
        this.pendingSell.set(mint, this.slot);
      }
    }

    // ---- ladder adds into proven runners
    for (const [mint, hold] of this.holdings) {
      if (orders.length >= maxOrders) break;
      if (this.pendingBuy.has(mint) || this.pendingSell.has(mint)) continue;
      const c = this.coins.get(mint);
      const meta = this.meta.get(mint);
      if (!c || !meta || c.complete || c.creatorSold) continue;
      if (this.slot - meta.lastBuySlot < 25) continue;
      if (hold.costSol >= 3.2) continue;
      const ratio = this.sellValueSol(c, hold.tokens) / Math.max(hold.costSol, 1e-9);
      const mom = this.momentum(c, 40);
      this.decayFlow(c, this.slot);
      // Ladder only into proof: +75% on the stake with flow still rising.
      if (ratio < 1.75 || mom === null || mom <= 0) continue;
      if (this.buyShare(c) < 0.62) continue;
      const size = Math.min(this.orderCapSol(c), 0.85, 3.2 - hold.costSol, freeCash * 0.5);
      if (size < 0.03) continue;
      orders.push(this.buyOrder(mint, size));
      this.pendingBuy.set(mint, this.slot);
      meta.lastBuySlot = this.slot;
      freeCash -= size;
    }

    // ---- fresh probes (and the guardrail pacer)
    const committed = new Set<string>([...this.holdings.keys(), ...this.pendingBuy.keys()]);
    const paceTarget = Math.min(24, Math.floor(elapsed / 1_400));
    const behindPace = this.boughtCoins.size + this.pendingBuy.size < paceTarget;
    const lateWindow = elapsed > WINDOW_SLOTS - 4_000;
    if (committed.size < this.hello.caps.max_open_positions && (!lateWindow || behindPace)) {
      interface Cand { c: Coin; score: number; guardrail: boolean }
      const cands: Cand[] = [];
      for (const c of this.coins.values()) {
        if (committed.has(c.mint) || c.complete || c.creatorSold) continue;
        if (this.slot - c.lastTradeSlot > 30) continue;
        const age = this.slot - c.firstSlot;
        const mom = this.momentum(c, 40);
        if (mom === null) continue;
        this.decayFlow(c, this.slot);
        const share = this.buyShare(c);
        const buyers = this.recentBuyers(c);
        const strong =
          age <= 220 && mom >= 0.42 && share >= 0.74 && buyers >= 14 &&
          c.trades >= 28 && c.realReserveSol >= 5 && c.realReserveSol <= 45;
        const pacer =
          behindPace && age <= 700 && mom >= 0.16 && share >= 0.6 &&
          buyers >= 6 && c.trades >= 10 &&
          c.realReserveSol >= 2 && c.realReserveSol <= 90;
        if (!strong && !pacer) continue;
        const score = mom * 2 + share + Math.min(buyers, 40) / 40 +
          Math.min(c.realReserveSol, 45) / 90;
        cands.push({ c, score, guardrail: !strong });
      }
      cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      let probes = 0;
      for (const { c, guardrail } of cands) {
        if (orders.length >= maxOrders || probes >= 3) break;
        if (committed.size >= this.hello.caps.max_open_positions) break;
        const cap = this.orderCapSol(c);
        const size = guardrail
          ? Math.min(cap, 0.012)
          : Math.min(cap, 0.4, freeCash * 0.35);
        if (size < 0.01 || size > freeCash) continue;
        orders.push(this.buyOrder(c.mint, size));
        this.pendingBuy.set(c.mint, this.slot);
        committed.add(c.mint);
        freeCash -= size;
        probes++;
      }
    }

    // Prune coins we will never trade again, to bound memory.
    if (this.coins.size > 4_000) {
      for (const [mint, c] of this.coins) {
        if (this.holdings.has(mint) || this.pendingBuy.has(mint)) continue;
        if (this.slot - c.lastTradeSlot > 1_500) this.coins.delete(mint);
        if (this.coins.size <= 3_000) break;
      }
    }
    return orders.slice(0, maxOrders);
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { type: string; seq?: number };
      if (msg.type === 'hello') {
        bot.onHello(msg as unknown as Hello);
      } else if (msg.type === 'batch') {
        const batch = msg as unknown as Batch;
        const orders = bot.onBatch(batch);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

main().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
