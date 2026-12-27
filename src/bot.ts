// Borneo Options Desk — live tick. Run every 10 minutes by cron.
// Idempotent: the order counter is persisted BEFORE each order is sent
// (write-ahead), client_order_id mf1.<commit8>.<n> is the idempotency key,
// and unknown outcomes are reconciled by listing orders before retrying.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONFIG, selectCondorEV, sizeCondor, splitKey, roundToIncrement, type Config, type Condor } from "./strategy.ts";
import { Venue, fetchMarket, loadState, saveState, type BotState, type Market } from "./venue.ts";

const HOME = homedir();
const CREDS = process.env.PREDICTED_CREDS || join(HOME, ".makefun/predicted-options-all-week-01.json");
const STATE_PATH = process.env.BORNEO_STATE || join(HOME, ".makefun/predicted-options-all-week-01-state.json");
const CONFIG_PATH = process.env.BORNEO_CONFIG || join(HOME, ".makefun/predicted-options-all-week-01-config.json");
const DRY = process.argv.includes("--dry-run");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

function loadConfig(): Config {
  let cfg = { ...DEFAULT_CONFIG };
  if (existsSync(CONFIG_PATH)) cfg = { ...cfg, ...JSON.parse(readFileSync(CONFIG_PATH, "utf8")) };
  if (process.env.BORNEO_COMMIT8) cfg.commit8 = process.env.BORNEO_COMMIT8;
  return cfg;
}

const PRICE_INC: Record<string, number> = { BTC: 5, ETH: 0.2 };
const QTY_INC: Record<string, number> = { BTC: 0.01, ETH: 0.1 };

class Trader {
  venue: Venue; cfg: Config; state: BotState;
  constructor(venue: Venue, cfg: Config, state: BotState) {
    this.venue = venue; this.cfg = cfg; this.state = state;
  }
  nextTag(): string {
    if (DRY) return `mf1.${this.cfg.commit8}.dry`;
    this.state.counter += 1;
    saveState(STATE_PATH, this.state); // write-ahead before sending
    return `mf1.${this.cfg.commit8}.${this.state.counter}`;
  }
  // Place one limit leg at the touch; poll briefly; cancel if unfilled.
  async leg(symbol: string, side: "buy" | "sell", qty: number, limitUsd: number, cur: string): Promise<any> {
    const inc = PRICE_INC[cur];
    const price = roundToIncrement(limitUsd, inc, side === "buy" ? "up" : "down");
    const tag = this.nextTag();
    const body = {
      client_order_id: tag, symbol, asset_class: "option", side,
      qty: String(qty), type: "limit", limit_price: String(price), time_in_force: "gtc",
    };
    log(`ORDER ${tag} ${side} ${qty} ${symbol} @ ${price}${DRY ? " (dry)" : ""}`);
    if (DRY) return { status: "dry", filled_qty: "0", client_order_id: tag };
    let resp: any;
    try {
      resp = await this.venue.placeOrder(body);
    } catch (e: any) {
      // Unknown outcome: reconcile by client_order_id before giving up.
      log(`order error ${tag}: ${e.message}; reconciling`);
      const found = await this.venue.orderByClientId(tag).catch(() => null);
      const items = found?.orders || found?.items || [];
      if (items.length) resp = { order: items[0] };
      else throw e;
    }
    let order = resp.order || resp;
    for (let i = 0; i < 25 && (order.status === "accepted" || order.status === "partially_filled"); i++) { // up to ~75s: some legs fill slowly
      await sleep(3000);
      const r = await this.venue.getOrder(order.id).catch(() => null);
      if (r) order = r.order || r;
    }
    if (order.status === "accepted" || order.status === "partially_filled") {
      log(`cancelling unfilled ${tag} status=${order.status} filled=${order.filled_qty}`);
      await this.venue.cancelOrder(order.id).catch((e) => log(`cancel failed ${tag}: ${e.message}`));
      await sleep(1500);
      const r = await this.venue.getOrder(order.id).catch(() => null);
      if (r) order = r.order || r;
    }
    log(`RESULT ${tag} status=${order.status} filled=${order.filled_qty}/${qty} avg=${order.avg_fill_price || "-"} fees=${order.fees || "0"}${order.reason ? " reason=" + order.reason : ""}`);
    return order;
  }
}

function condorLegs(c: Condor, aggression: number) {
  // Open wings first (defined risk before short), close shorts first.
  // aggression 1 = cross to touch; <1 posts inside the spread for
  // price improvement (unfilled legs are cancelled, never chased blind).
  const buyPx = (l: Condor["longPut"]) => (l.bidUsd + l.askUsd) / 2 + aggression * (l.askUsd - l.bidUsd) / 2;
  const sellPx = (l: Condor["shortPut"]) => (l.bidUsd + l.askUsd) / 2 - aggression * (l.askUsd - l.bidUsd) / 2;
  return {
    open: [
      { leg: c.longPut, side: "buy" as const, px: buyPx(c.longPut) },
      { leg: c.longCall, side: "buy" as const, px: buyPx(c.longCall) },
      { leg: c.shortPut, side: "sell" as const, px: sellPx(c.shortPut) },
      { leg: c.shortCall, side: "sell" as const, px: sellPx(c.shortCall) },
    ],
  };
}

async function main(): Promise<void> {
  const cfg = loadConfig();
  const state = loadState(STATE_PATH);
  const venue = new Venue(CREDS);
  const now = new Date();
  log(`tick start dry=${DRY} enabled=${cfg.enabled} commit8=${cfg.commit8 || "(unset)"}`);
  if (!cfg.enabled) { log("disabled by config; no-op"); return; }
  if (!/^[0-9a-f]{8}$/.test(cfg.commit8) && !DRY) {
    log("commit8 not set to final commit; refusing to trade untagged"); return;
  }

  const [account, positions, orders, btc, eth] = await Promise.all([
    venue.account(), venue.positions(), venue.orders(),
    fetchMarket("BTC"), fetchMarket("ETH"),
  ]);
  const equity = Number(account.equity);
  const starting = Number(account.starting_cash || 100000);
  const fills = orders.filter((o: any) => Number(o.filled_qty) > 0).length;
  state.fillsSeen = fills;
  log(`equity=${equity.toFixed(2)} cash=${account.cash} realized=${account.realized_pnl} unrealized=${account.unrealized_pnl} fees=${account.fees_total} positions=${positions.length} fills=${fills}`);
  for (const p of positions) log(`POS ${p.symbol} qty=${p.qty} avg=${p.avg_cost} mark=${p.mark_price ?? "-"} upnl=${p.unrealized_pnl ?? "-"}`);
  for (const m of [btc, eth]) log(`MKT ${m.underlying} spot=${m.spot.toFixed(2)} ivAtm=${(m.ivAtm * 100).toFixed(1)} rv72=${(m.rv72h * 100).toFixed(1)} iv/rv=${m.rv72h ? (m.ivAtm / m.rv72h).toFixed(2) : "-"} trend7d=${(m.trend7d * 100).toFixed(2)}%`);

  const split = splitKey(now);
  if (state.split !== split) {
    state.split = split; state.splitStartEquity = equity;
    log(`new split ${split} startEquity=${equity.toFixed(2)}`);
  }
  const splitPnlFrac = state.splitStartEquity ? equity / state.splitStartEquity - 1 : 0;
  log(`split=${split} splitPnl=${(splitPnlFrac * 100).toFixed(3)}% banked=${state.bankedSplit === split} stopped=${state.stoppedSplit === split}`);

  const trader = new Trader(venue, cfg, state);
  const markets: Record<string, Market> = { BTC: btc, ETH: eth };
  const posBySymbol = new Map(positions.map((p: any) => [p.symbol, p]));

  const closeAll = async (why: string) => {
    // Buy back shorts first, then sell longs: never naked mid-exit.
    const shorts = positions.filter((p: any) => Number(p.qty) < 0);
    const longs = positions.filter((p: any) => Number(p.qty) > 0);
    for (const p of [...shorts, ...longs]) {
      const cur = p.symbol.startsWith("BTC") ? "BTC" : "ETH";
      const m = markets[cur];
      const leg = [...m.chains.values()].flat().find((l) => l.symbol === p.symbol);
      const qty = Math.abs(Number(p.qty));
      if (!leg) { log(`close ${p.symbol}: no chain quote, skipping this tick`); continue; }
      const side = Number(p.qty) < 0 ? "buy" : "sell";
      const px = side === "buy" ? leg.askUsd * 1.02 : leg.bidUsd * 0.98;
      log(`CLOSE (${why}) ${side} ${qty} ${p.symbol}`);
      await trader.leg(p.symbol, side as "buy" | "sell", qty, px, cur);
    }
    state.condors = {}; state.pending = {};
  };

  // --- hard guards first ---
  if (now >= new Date(cfg.closeAllAfter) && positions.length) {
    await closeAll("close-all clock"); saveState(STATE_PATH, state); return;
  }
  if (equity < starting * cfg.equityFloorFrac && positions.length) {
    log(`RUIN FLOOR equity ${equity} < ${starting * cfg.equityFloorFrac}`);
    await closeAll("ruin floor"); saveState(STATE_PATH, state); return;
  }
  if (splitPnlFrac >= cfg.bankFrac && state.bankedSplit !== split) {
    log(`BANK split gain ${(splitPnlFrac * 100).toFixed(3)}% >= ${(cfg.bankFrac * 100).toFixed(2)}%`);
    if (positions.length) await closeAll("bank");
    state.bankedSplit = split; saveState(STATE_PATH, state); return;
  }
  if (splitPnlFrac <= -cfg.dailyStopFrac && state.stoppedSplit !== split) {
    log(`DAILY STOP split loss ${(splitPnlFrac * 100).toFixed(3)}%`);
    if (positions.length) await closeAll("daily stop");
    state.stoppedSplit = split; saveState(STATE_PATH, state); return;
  }
  if (state.bankedSplit === split || state.stoppedSplit === split) {
    log("split already banked/stopped; sitting out"); saveState(STATE_PATH, state); return;
  }

  // --- complete any partially-filled condor first (never leave a
  // half-built structure: missing legs are placed at fresh touch) ---
  state.pending = state.pending || {};
  for (const [cur, rec] of Object.entries(state.pending)) {
    const m = markets[cur];
    const legs = [...m.chains.values()].flat();
    let done = true;
    for (const sym of rec.legs) {
      const held = posBySymbol.get(sym);
      const want = rec.sides[sym] === "buy" ? rec.qty : -rec.qty;
      if (held && Math.abs(Number(held.qty) - want) < 1e-9) continue;
      const leg = legs.find((l) => l.symbol === sym);
      if (!leg) { log(`pending ${cur} ${sym}: no quote`); done = false; continue; }
      const side = rec.sides[sym];
      const px = side === "buy" ? leg.askUsd : leg.bidUsd;
      log(`COMPLETE pending ${cur}: ${side} ${rec.qty} ${sym}`);
      const order = await trader.leg(sym, side, rec.qty, px, cur);
      if (Number(order.filled_qty) < rec.qty * 0.99) done = false;
    }
    if (done) {
      state.condors[cur] = { expiry: rec.expiry, qty: rec.qty, creditUsd: rec.creditUsd, openedAt: rec.openedAt, legs: rec.legs };
      delete state.pending[cur];
      log(`pending ${cur} completed -> condor active`);
    }
    saveState(STATE_PATH, state);
    return;
  }

  // --- manage open condors: TP / SL / breach, from live marks ---
  for (const [cur, rec] of Object.entries(state.condors)) {
    const m = markets[cur];
    const legs = [...m.chains.values()].flat();
    let valueUsd = 0; let complete = true; let breach = false;
    for (const sym of rec.legs) {
      const p = posBySymbol.get(sym);
      const leg = legs.find((l) => l.symbol === sym);
      if (!p || !leg) { complete = false; continue; }
      const q = Number(p.qty);
      // Exit value at touch: longs sell at bid, shorts buy at ask.
      valueUsd += q > 0 ? q * leg.bidUsd : q * leg.askUsd;
      if (q < 0) {
        const dist = Math.abs(m.spot / leg.strike - 1);
        if (dist < cfg.breachBufferFrac) breach = true;
      }
    }
    if (!complete) { log(`condor ${cur}: positions/chain incomplete, holding`); continue; }
    const creditTotal = rec.creditUsd * rec.qty;
    const pnl = creditTotal + valueUsd; // valueUsd is negative (net short)
    log(`condor ${cur} qty=${rec.qty} credit=${creditTotal.toFixed(2)} exitValue=${valueUsd.toFixed(2)} pnl=${pnl.toFixed(2)} captured=${creditTotal ? (pnl / creditTotal * 100).toFixed(1) : "-"}% breach=${breach}`);
    if (breach || pnl >= cfg.takeProfitFrac * creditTotal || pnl <= -cfg.stopLossMultiple * creditTotal) {
      const why = breach ? "breach" : pnl >= 0 ? "take-profit" : "stop-loss";
      log(`EXIT condor ${cur}: ${why}`);
      const mine = positions.filter((p: any) => rec.legs.includes(p.symbol));
      const saved = positions.slice();
      positions.length = 0; positions.push(...mine);
      await closeAll(why);
      positions.length = 0; positions.push(...saved.filter((p: any) => !rec.legs.includes(p.symbol)));
      delete state.condors[cur];
      saveState(STATE_PATH, state);
      return; // one structural action per tick keeps reconciliation simple
    }
  }

  // --- open new condors where flat ---
  if (now >= new Date(cfg.noNewAfter)) { log("past no-new clock"); saveState(STATE_PATH, state); return; }
  for (const cur of ["BTC", "ETH"] as const) {
    if (state.condors[cur]) continue;
    const held = positions.some((p: any) => p.symbol.startsWith(cur));
    if (held) { log(`${cur}: positions exist but no condor record; not adding`); continue; }
    const m = markets[cur];
    const ratio = m.rv72h ? m.ivAtm / m.rv72h : 0;
    if (ratio < cfg.minIvRvRatio) { log(`${cur}: IV/RV ${ratio.toFixed(2)} < ${cfg.minIvRvRatio}; premium not rich enough`); continue; }
    // Search every expiry 6-35 days out; far-dated far-OTM spreads can
    // carry the best edge per max-loss when skew is steep and spreads
    // are tight, while near expiries win when theta is rich.
    let condor = null; let expiry = "";
    for (const [exp, years] of m.expiryYears) {
      if (years < 6 / 365 || years > 35 / 365) continue;
      const c = selectCondorEV(cur, exp, m.spot, years, m.chains.get(exp) || [], cfg, m.rv72h, m.ivAtm);
      if (c && (!condor || c.score > condor.score)) { condor = c; expiry = exp; }
    }
    if (!condor) { log(`${cur}: no condor passed EV gates on any expiry`); continue; }
    const frac = cur === "BTC" ? cfg.maxLossFracBtc : cfg.maxLossFracEth;
    const qty = sizeCondor(condor, equity, frac, QTY_INC[cur]);
    log(`PLAN ${cur} ${expiry} qty=${qty} credit/unit=${condor.creditUsd.toFixed(2)} width=${condor.widthUsd} maxLoss/unit=${condor.maxLossUsd.toFixed(2)} creditTotal=${(condor.creditUsd * qty).toFixed(2)} netDelta=${condor.netDelta.toFixed(3)} edge/unit=${condor.edgeUsd.toFixed(2)} score=${condor.score.toFixed(3)} strikes P${condor.longPut.strike}/${condor.shortPut.strike} C${condor.shortCall.strike}/${condor.longCall.strike}`);
    if (qty <= 0) continue;
    state.pending = state.pending || {};
    state.pending[cur] = {
      expiry, qty, creditUsd: condor.creditUsd, openedAt: now.toISOString(),
      legs: [condor.longPut.symbol, condor.shortPut.symbol, condor.shortCall.symbol, condor.longCall.symbol],
      sides: { [condor.longPut.symbol]: "buy", [condor.shortPut.symbol]: "sell", [condor.shortCall.symbol]: "sell", [condor.longCall.symbol]: "buy" },
    };
    saveState(STATE_PATH, state);
    let allFilled = true;
    for (const { leg, side, px } of condorLegs(condor, cfg.limitAggression).open) {
      const order = await trader.leg(leg.symbol, side, qty, px, cur);
      if (!DRY && Number(order.filled_qty) < qty * 0.99) { allFilled = false; log(`leg ${leg.symbol} not fully filled; stopping open sequence`); break; }
    }
    if (allFilled && !DRY) {
      delete state.pending[cur];
      state.condors[cur] = {
        expiry, qty, creditUsd: condor.creditUsd, openedAt: now.toISOString(),
        legs: [condor.longPut.symbol, condor.shortPut.symbol, condor.shortCall.symbol, condor.longCall.symbol],
      };
    }
    saveState(STATE_PATH, state);
    return; // one underlying per tick
  }
  state.lastTick = now.toISOString();
  saveState(STATE_PATH, state);
  log("tick done");
}

main().catch((e) => { console.error(new Date().toISOString(), "TICK ERROR", e); process.exit(1); });
