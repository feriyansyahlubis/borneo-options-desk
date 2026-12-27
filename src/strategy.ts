// Borneo Options Desk — pure strategy math (no I/O, unit-tested).
//
// Thesis: Deribit BTC/ETH implied vol (DVOL ~62-68 at race start) sits well
// above recent realized vol (72h RV ~37-41). Harvest that volatility risk
// premium with DEFINED-RISK iron condors (vertical credit spreads both
// sides), tilted bullish (put side closer/larger: put skew pays more and
// the 7-day trend was up). Gamma=10 MPPM punishes variance hard, so sizing
// is capped by worst-case spread loss, profits are banked per NYSE split,
// and a daily stop cuts the condor before gamma can run.
//
// Every structure is long its wings before it is short anything, so the
// worst case is always width - credit, never naked.

export interface ChainLeg {
  symbol: string; // predicted.gg symbol, e.g. BTC_USDC-8JAN27-46000-P
  strike: number;
  type: "call" | "put";
  bidUsd: number; // touch bid converted to USD
  askUsd: number;
  markUsd: number;
  iv: number; // annualized, fraction
  openInterest: number;
}

export interface Condor {
  underlying: string;
  expiry: string; // e.g. 8JAN27
  shortPut: ChainLeg;
  longPut: ChainLeg;
  shortCall: ChainLeg;
  longCall: ChainLeg;
  creditUsd: number; // per 1 unit, at touch (sell bids, buy asks)
  widthUsd: number; // wider of the two wings, per unit
  maxLossUsd: number; // per unit
  netDelta: number; // per unit, in underlying units
}

export interface Config {
  // worst-case loss budget per underlying, fraction of equity
  maxLossFracBtc: number;
  maxLossFracEth: number;
  // delta targets for strike selection
  shortPutDelta: number;
  longPutDelta: number;
  shortCallDelta: number;
  longCallDelta: number;
  // quality gates
  minCreditWidth: number; // credit / width floor
  maxLegSpreadFrac: number; // (ask-bid)/mid ceiling per leg
  minOpenInterest: number;
  // exits
  takeProfitFrac: number; // close when this fraction of credit captured
  stopLossMultiple: number; // close when loss >= multiple * credit
  breachBufferFrac: number; // close when spot within this frac of a short strike
  // split (NYSE trading day) guards, fraction of split-start equity
  bankFrac: number; // lock gains and sit out the rest of the split
  dailyStopFrac: number; // cut everything for the split
  equityFloorFrac: number; // ruin guard vs starting cash
  // regime
  minIvRvRatio: number; // only sell premium when IV >> realized
  // hard clock (UTC ISO)
  noNewAfter: string;
  closeAllAfter: string;
  deadline: string;
  enabled: boolean;
  commit8: string;
  limitAggression: number; // 1 = at touch, 0 = at mid (price improvement probe)
}

export const DEFAULT_CONFIG: Config = {
  maxLossFracBtc: 0.032,
  maxLossFracEth: 0.024,
  shortPutDelta: 0.16,
  longPutDelta: 0.07,
  shortCallDelta: 0.13,
  longCallDelta: 0.06,
  minCreditWidth: 0.12,
  maxLegSpreadFrac: 0.095, // venue refuses option orders when spread >10% of mid
  minOpenInterest: 10,
  takeProfitFrac: 0.55,
  stopLossMultiple: 1.8,
  breachBufferFrac: 0.012,
  bankFrac: 0.0045,
  dailyStopFrac: 0.0035,
  equityFloorFrac: 0.965,
  minIvRvRatio: 1.2,
  noNewAfter: "2027-01-04T15:00:00Z",
  closeAllAfter: "2027-01-04T19:00:00Z",
  deadline: "2027-01-04T21:30:00Z",
  enabled: true,
  commit8: "",
  limitAggression: 1,
};

// --- Black-Scholes (European, no rates: Deribit crypto options) ---
function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const p = 1 - Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? p : 1 - p;
}

export function bsDelta(spot: number, strike: number, years: number, iv: number, type: "call" | "put"): number {
  if (years <= 0 || iv <= 0) return type === "call" ? (spot > strike ? 1 : 0) : spot < strike ? -1 : 0;
  const d1 = (Math.log(spot / strike) + 0.5 * iv * iv * years) / (iv * Math.sqrt(years));
  return type === "call" ? normCdf(d1) : normCdf(d1) - 1;
}

export function bsPrice(spot: number, strike: number, years: number, iv: number, type: "call" | "put"): number {
  if (years <= 0) return type === "call" ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  const sq = iv * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + 0.5 * iv * iv * years) / sq;
  const d2 = d1 - sq;
  return type === "call"
    ? spot * normCdf(d1) - strike * normCdf(d2)
    : strike * normCdf(-d2) - spot * normCdf(-d1);
}

// --- strike selection ---
function pickByDelta(legs: ChainLeg[], spot: number, years: number, targetAbsDelta: number, cfg: Config): ChainLeg | null {
  let best: ChainLeg | null = null;
  let bestErr = Infinity;
  for (const leg of legs) {
    if (leg.bidUsd <= 0 || leg.askUsd <= leg.bidUsd) continue;
    const mid = (leg.bidUsd + leg.askUsd) / 2;
    if ((leg.askUsd - leg.bidUsd) / mid > cfg.maxLegSpreadFrac) continue;
    if (leg.openInterest < cfg.minOpenInterest) continue;
    const d = Math.abs(bsDelta(spot, leg.strike, years, leg.iv, leg.type));
    const err = Math.abs(d - targetAbsDelta);
    if (err < bestErr) { bestErr = err; best = leg; }
  }
  return best;
}

export function selectCondor(
  underlying: string, expiry: string, spot: number, yearsToExpiry: number,
  chain: ChainLeg[], cfg: Config,
): Condor | null {
  const puts = chain.filter((l) => l.type === "put" && l.strike < spot);
  const calls = chain.filter((l) => l.type === "call" && l.strike > spot);
  const shortPut = pickByDelta(puts, spot, yearsToExpiry, cfg.shortPutDelta, cfg);
  const shortCall = pickByDelta(calls, spot, yearsToExpiry, cfg.shortCallDelta, cfg);
  if (!shortPut || !shortCall) return null;
  const longPut = pickByDelta(puts.filter((l) => l.strike < shortPut.strike), spot, yearsToExpiry, cfg.longPutDelta, cfg);
  const longCall = pickByDelta(calls.filter((l) => l.strike > shortCall.strike), spot, yearsToExpiry, cfg.longCallDelta, cfg);
  if (!longPut || !longCall) return null;
  const creditUsd = shortPut.bidUsd - longPut.askUsd + shortCall.bidUsd - longCall.askUsd;
  const widthUsd = Math.max(shortPut.strike - longPut.strike, longCall.strike - shortCall.strike);
  if (creditUsd <= 0 || widthUsd <= 0) return null;
  if (creditUsd / widthUsd < cfg.minCreditWidth) return null;
  const netDelta =
    -bsDelta(spot, shortPut.strike, yearsToExpiry, shortPut.iv, "put")
    + bsDelta(spot, longPut.strike, yearsToExpiry, longPut.iv, "put")
    - bsDelta(spot, shortCall.strike, yearsToExpiry, shortCall.iv, "call")
    + bsDelta(spot, longCall.strike, yearsToExpiry, longCall.iv, "call");
  return {
    underlying, expiry, shortPut, longPut, shortCall, longCall,
    creditUsd, widthUsd, maxLossUsd: widthUsd - creditUsd, netDelta,
  };
}

// Size so worst-case loss fits the budget; round DOWN to qty increment.
export function sizeCondor(condor: Condor, equity: number, maxLossFrac: number, qtyIncrement: number): number {
  if (condor.maxLossUsd <= 0) return 0;
  const raw = (equity * maxLossFrac) / condor.maxLossUsd;
  return Math.round(Math.floor(raw / qtyIncrement) * qtyIncrement * 1e6) / 1e6;
}

// --- NYSE split key: splits run close-to-close; EST close 21:00Z
// (2026-12-31 early close 18:00Z). Returns the split's closing date label.
export function splitKey(now: Date): string {
  const boundaries: Array<[string, string]> = [
    ["2026-12-28T21:00:00Z", "2026-12-28"],
    ["2026-12-29T21:00:00Z", "2026-12-29"],
    ["2026-12-30T21:00:00Z", "2026-12-30"],
    ["2026-12-31T18:00:00Z", "2026-12-31"],
    ["2027-01-04T21:00:00Z", "2027-01-04"],
  ];
  for (const [t, label] of boundaries) if (now < new Date(t)) return label;
  return "after";
}

// MPPM(gamma) approximation for planning: annualized certainty equivalent
// of daily split returns, CE = -(1/gamma) * ln(mean(exp(-gamma*r))).
export function mppmApprox(dailyReturns: number[], gamma = 10): number {
  if (!dailyReturns.length) return 0;
  const m = dailyReturns.reduce((a, r) => a + Math.exp(-gamma * r), 0) / dailyReturns.length;
  return -252 / gamma * Math.log(m);
}

export function roundToIncrement(price: number, increment: number, dir: "up" | "down"): number {
  const q = price / increment;
  const r = (dir === "up" ? Math.ceil(q - 1e-9) : Math.floor(q + 1e-9)) * increment;
  return Math.round(r * 1e6) / 1e6;
}

// --- Revision: expected-value condor selection ---
// Fixed delta targets leave money on the table when the smile is steep:
// a nearer short strike can pay far more credit per unit of max loss.
// Enumerate candidate spreads and score each by
//   edge = touch credit - fair value at scenario vol
// where scenario vol blends realized vol up toward IV (conservative:
// assume only part of the IV/RV gap is harvestable). Maximize
// edge / maxLoss subject to delta, width and liquidity constraints.
export function condorFairValue(c: Omit<Condor, "creditUsd" | "widthUsd" | "maxLossUsd" | "netDelta">,
  spot: number, years: number, volScale: number): number {
  const v = (leg: ChainLeg) => bsPrice(spot, leg.strike, years, Math.max(0.05, leg.iv * volScale), leg.type);
  return v(c.shortPut) - v(c.longPut) + v(c.shortCall) - v(c.longCall);
}

export function selectCondorEV(
  underlying: string, expiry: string, spot: number, yearsToExpiry: number,
  chain: ChainLeg[], cfg: Config, rv: number, ivAtm: number,
): (Condor & { edgeUsd: number; score: number }) | null {
  const scenarioVol = Math.min(ivAtm, rv * 1.25); // assume RV rises 25% toward IV
  const volScale = ivAtm > 0 ? scenarioVol / ivAtm : 0.85;
  const liquid = (l: ChainLeg) => l.bidUsd > 0 && l.askUsd > l.bidUsd
    && (l.askUsd - l.bidUsd) / ((l.bidUsd + l.askUsd) / 2) <= cfg.maxLegSpreadFrac
    && l.openInterest >= cfg.minOpenInterest;
  const puts = chain.filter((l) => l.type === "put" && l.strike < spot && liquid(l));
  const calls = chain.filter((l) => l.type === "call" && l.strike > spot && liquid(l));
  const delta = (l: ChainLeg) => Math.abs(bsDelta(spot, l.strike, yearsToExpiry, l.iv, l.type));
  let best: (Condor & { edgeUsd: number; score: number }) | null = null;
  for (const shortPut of puts) {
    const dsp = delta(shortPut);
    if (dsp < 0.09 || dsp > 0.25) continue;
    for (const longPut of puts) {
      if (longPut.strike >= shortPut.strike) continue;
      const wPut = shortPut.strike - longPut.strike;
      if (wPut < spot * 0.02 || wPut > spot * 0.07) continue;
      for (const shortCall of calls) {
        const dsc = delta(shortCall);
        if (dsc < 0.07 || dsc > 0.22) continue;
        for (const longCall of calls) {
          if (longCall.strike <= shortCall.strike) continue;
          const wCall = longCall.strike - shortCall.strike;
          if (wCall < spot * 0.02 || wCall > spot * 0.07) continue;
          // Venue fill rules: buy pays ask, sell gets bid; spread >5% of
          // mid pays 10% of spread beyond touch; Deribit fee 0.03% of coin
          // value per fill capped at 12.5% of premium. Net all of it.
          const penalty = (l: ChainLeg) => {
            const mid = (l.bidUsd + l.askUsd) / 2;
            return mid > 0 && (l.askUsd - l.bidUsd) / mid > 0.05 ? 0.1 * (l.askUsd - l.bidUsd) : 0;
          };
          const fee = (l: ChainLeg) => Math.min(0.0003 * spot, 0.125 * (l.bidUsd + l.askUsd) / 2);
          const legs4 = [shortPut, longPut, shortCall, longCall];
          const openCosts = legs4.reduce((a, l) => a + penalty(l) + fee(l), 0);
          const creditUsd = shortPut.bidUsd - longPut.askUsd + shortCall.bidUsd - longCall.askUsd - openCosts;
          const widthUsd = Math.max(wPut, wCall);
          if (creditUsd <= 0 || creditUsd / widthUsd < Math.max(cfg.minCreditWidth, 0.14)) continue;
          const base = { underlying, expiry, shortPut, longPut, shortCall, longCall };
          const fair = condorFairValue(base, spot, yearsToExpiry, volScale);
          // Reserve half the exit spread: closing crosses the touch again.
          const exitSpread = 0.5 * legs4.reduce((a, l) => a + penalty(l) + fee(l), 0); // held to deadline mark unless TP/SL
          const edgeUsd = creditUsd - fair - exitSpread;
          const maxLossUsd = widthUsd - creditUsd;
          if (edgeUsd <= 0 || maxLossUsd <= 0) continue;
          const score = edgeUsd / maxLossUsd;
          if (!best || score > best.score) {
            const netDelta =
              -bsDelta(spot, shortPut.strike, yearsToExpiry, shortPut.iv, "put")
              + bsDelta(spot, longPut.strike, yearsToExpiry, longPut.iv, "put")
              - bsDelta(spot, shortCall.strike, yearsToExpiry, shortCall.iv, "call")
              + bsDelta(spot, longCall.strike, yearsToExpiry, longCall.iv, "call");
            best = { ...base, creditUsd, widthUsd, maxLossUsd, netDelta, edgeUsd, score };
          }
        }
      }
    }
  }
  return best;
}
