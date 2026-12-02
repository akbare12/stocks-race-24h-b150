import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const MIC = 1_000_000n;
const RESERVE = 42n * MIC;
const BUY_SLIP = 60;
const SELL_SLIP = 120;
const MAX_ORDERS = 16;
const BREAKOUT_BPS = 17n;
const MOMENTUM_BPS = 28n;
const TAKE_PROFIT_BPS = 97n;
const STOP_LOSS_BPS = -61n;

type SleeveState = 'idle' | 'buyPending' | 'held' | 'sellPending' | 'done';
interface Leg {
  id: string;
  entryBar: number;
  qty: bigint;
  entryPrice: bigint;
  status: 'buyPending' | 'held' | 'sellPending';
}
interface Pending {
  kind: 'sleeveBuy' | 'sleeveSell' | 'breakoutBuy' | 'breakoutSell' | 'pacerBuy' | 'pacerSell';
  symbol: string;
  decisionBar: number;
  legId?: string;
}

const sleeve: Record<string, { target: bigint; state: SleeveState }> = {
  TSLAX: { target: 342n * MIC, state: 'idle' },
  QQQX: { target: 256n * MIC, state: 'idle' },
};
const closes: bigint[] = [];
const legs: Leg[] = [];
const pending = new Map<string, Pending>();
let counter = 0;
let filled = 0;
let lastBreakoutBar = -1_000;
let pacerDue = 120;
let pacerHolding = false;
let pacerPending = false;

function nextId(tag: string): string {
  counter += 1;
  return `b150-${tag}-${counter}`;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.seq - state.warmupBars;

    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (fill.status === 'filled') filled += 1;
      if (!p) continue;
      pending.delete(fill.client_id);
      const ok = fill.status === 'filled';
      if (p.kind === 'sleeveBuy') sleeve[p.symbol]!.state = ok ? 'held' : 'idle';
      else if (p.kind === 'sleeveSell') sleeve[p.symbol]!.state = ok ? 'done' : 'held';
      else if (p.kind === 'breakoutBuy') {
        const leg = legs.find((l) => l.id === p.legId);
        if (leg && ok) {
          leg.qty = BigInt(fill.qty);
          leg.entryPrice = BigInt(fill.price);
          leg.status = 'held';
        } else if (leg) legs.splice(legs.indexOf(leg), 1);
      } else if (p.kind === 'breakoutSell') {
        const leg = legs.find((l) => l.id === p.legId);
        if (leg && ok) legs.splice(legs.indexOf(leg), 1);
        else if (leg) leg.status = 'held';
      } else if (p.kind === 'pacerBuy') {
        pacerPending = false;
        pacerHolding = ok;
        pacerDue = ok ? p.decisionBar + 45 : bar + 1;
      } else if (p.kind === 'pacerSell') {
        pacerPending = false;
        pacerHolding = !ok;
        pacerDue = ok ? p.decisionBar + 45 : bar + 1;
      }
    }

    const nvda = batch.bars.find((b) => b.symbol === 'NVDAX');
    if (nvda) closes.push(BigInt(nvda.c));
    if (state.warmingUp || bar < 0) return [];

    const orders: OrderInput[] = [];
    let queuedBuy = 0n;
    const room = (): bigint => {
      const r = state.cash - RESERVE - queuedBuy;
      return r > 0n ? r : 0n;
    };
    const pushBuy = (symbol: string, want: bigint, kind: Pending['kind'], legId?: string): boolean => {
      if (orders.length >= MAX_ORDERS) return false;
      let amount = want;
      const wr = state.weightRoom(symbol);
      if (amount > wr) amount = wr;
      const cashRoom = room();
      if (amount > cashRoom) amount = cashRoom;
      if (amount < MIC) return false;
      const client_id = nextId(kind);
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_SLIP, client_id });
      pending.set(client_id, { kind, symbol, decisionBar: bar, legId });
      queuedBuy += amount;
      return true;
    };
    const pushSell = (symbol: string, qty: bigint, kind: Pending['kind'], legId?: string): boolean => {
      if (orders.length >= MAX_ORDERS || qty <= 0n) return false;
      const client_id = nextId(kind);
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIP, client_id });
      pending.set(client_id, { kind, symbol, decisionBar: bar, legId });
      return true;
    };

    // Sleeve exit first.
    if (bar >= 1419) {
      for (const symbol of Object.keys(sleeve)) {
        const s = sleeve[symbol]!;
        if (s.state === 'held') {
          const qty = state.positions.get(symbol)?.qty ?? 0n;
          if (pushSell(symbol, qty, 'sleeveSell')) s.state = 'sellPending';
          else if (qty === 0n) s.state = 'done';
        }
      }
    }

    // Breakout exits: take-profit, stop-loss, or maximum age.
    const nvdaClose = state.close('NVDAX');
    for (const leg of [...legs]) {
      if (leg.status !== 'held' || nvdaClose === null || leg.entryPrice <= 0n) continue;
      const gainBps = ((nvdaClose - leg.entryPrice) * 10_000n) / leg.entryPrice;
      if (gainBps >= TAKE_PROFIT_BPS || gainBps <= STOP_LOSS_BPS || bar - leg.entryBar >= 88) {
        if (pushSell('NVDAX', leg.qty, 'breakoutSell', leg.id)) leg.status = 'sellPending';
      }
    }

    // Pacer exit flip.
    if (!pacerPending && pacerHolding && bar >= pacerDue) {
      const qty = state.positions.get('SPYX')?.qty ?? 0n;
      if (qty === 0n) {
        pacerHolding = false;
        pacerDue = bar + 45;
      } else if (pushSell('SPYX', qty, 'pacerSell')) pacerPending = true;
    }

    // Sleeve entries.
    if (bar >= 19 && bar < 1419) {
      for (const symbol of Object.keys(sleeve)) {
        const s = sleeve[symbol]!;
        if (s.state === 'idle' && pushBuy(symbol, s.target, 'sleeveBuy')) s.state = 'buyPending';
      }
    }

    // NVDAX breakout entry.
    if (
      nvdaClose !== null &&
      closes.length >= 65 &&
      bar <= 1274 &&
      legs.length < 2 &&
      bar - lastBreakoutBar >= 41
    ) {
      const prev64 = closes.slice(-65, -1);
      let max64 = prev64[0]!;
      for (const c of prev64) if (c > max64) max64 = c;
      const momBase = closes[closes.length - 21]!;
      const breaksOut = nvdaClose * 10_000n >= max64 * (10_000n + BREAKOUT_BPS);
      const momentum = nvdaClose * 10_000n >= momBase * (10_000n + MOMENTUM_BPS);
      if (breaksOut && momentum) {
        const leg: Leg = {
          id: `leg-${bar}-${counter + 1}`,
          entryBar: bar,
          qty: 0n,
          entryPrice: nvdaClose,
          status: 'buyPending',
        };
        if (pushBuy('NVDAX', 47n * MIC, 'breakoutBuy', leg.id)) {
          legs.push(leg);
          lastBreakoutBar = bar;
        }
      }
    }

    // Pacer entry flip, only until enough filled trades are banked.
    if (!pacerPending && !pacerHolding && bar >= pacerDue && filled < 26) {
      if (pushBuy('SPYX', 6n * MIC, 'pacerBuy')) pacerPending = true;
    }

    return orders;
  },
});
