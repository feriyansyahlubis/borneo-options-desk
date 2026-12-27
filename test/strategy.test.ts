import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG, bsDelta, bsPrice, selectCondor, selectCondorEV, sizeCondor, splitKey, mppmApprox, roundToIncrement, type ChainLeg } from "../src/strategy.ts";
import { expiryDate } from "../src/venue.ts";

test("bs delta/price sanity", () => {
  const d = bsDelta(50000, 50000, 10 / 365, 0.6, "call");
  assert.ok(d > 0.5 && d < 0.56, `atm call delta ${d}`);
  assert.ok(Math.abs(bsDelta(50000, 50000, 10 / 365, 0.6, "put") - (d - 1)) < 1e-9);
  assert.ok(bsPrice(50000, 50000, 10 / 365, 0.6, "call") > 900);
  assert.equal(bsPrice(50000, 45000, 0, 0.6, "call"), 5000);
});

function chain(spot: number): ChainLeg[] {
  const legs: ChainLeg[] = [];
  for (let k = 38000; k <= 62000; k += 1000) {
    for (const type of ["call", "put"] as const) {
      const iv = 0.6 + Math.abs(k / spot - 1) * 0.3;
      const mid = bsPrice(spot, k, 11 / 365, iv, type);
      legs.push({
        symbol: `BTC_USDC-8JAN27-${k}-${type === "call" ? "C" : "P"}`,
        strike: k, type, bidUsd: mid * 0.96, askUsd: mid * 1.04, markUsd: mid, iv, openInterest: 100,
      });
    }
  }
  return legs;
}

test("condor selection is defined-risk and passes gates", () => {
  const c = selectCondor("BTC", "8JAN27", 50000, 11 / 365, chain(50000), DEFAULT_CONFIG);
  assert.ok(c);
  assert.ok(c!.longPut.strike < c!.shortPut.strike && c!.shortPut.strike < 50000);
  assert.ok(c!.shortCall.strike > 50000 && c!.longCall.strike > c!.shortCall.strike);
  assert.ok(c!.creditUsd > 0 && c!.maxLossUsd === c!.widthUsd - c!.creditUsd);
  assert.ok(c!.creditUsd / c!.widthUsd >= DEFAULT_CONFIG.minCreditWidth);
  const qty = sizeCondor(c!, 100000, DEFAULT_CONFIG.maxLossFracBtc, 0.01);
  assert.ok(qty > 0 && qty * c!.maxLossUsd <= 100000 * DEFAULT_CONFIG.maxLossFracBtc + 1e-6);
});

test("split keys follow NYSE closes", () => {
  assert.equal(splitKey(new Date("2026-12-28T10:00:00Z")), "2026-12-28");
  assert.equal(splitKey(new Date("2026-12-28T22:00:00Z")), "2026-12-29");
  assert.equal(splitKey(new Date("2026-12-31T17:00:00Z")), "2026-12-31");
  assert.equal(splitKey(new Date("2027-01-02T10:00:00Z")), "2027-01-04");
  assert.equal(splitKey(new Date("2027-01-05T00:00:00Z")), "after");
});

test("mppm approx rewards steady over swingy", () => {
  const steady = mppmApprox([0.004, 0.004, 0.004, 0.004, 0.004]);
  const swingy = mppmApprox([0.02, -0.012, 0.02, -0.012, 0.004]);
  assert.ok(steady > 0.95 && steady < 1.05, `steady ${steady}`);
  assert.ok(swingy < steady, `swingy ${swingy}`);
  assert.ok(mppmApprox([-0.01]) < -2.5);
});

test("rounding and expiry parsing", () => {
  assert.equal(roundToIncrement(767.3, 5, "down"), 765);
  assert.equal(roundToIncrement(767.3, 5, "up"), 770);
  assert.equal(roundToIncrement(14.37, 0.2, "down"), 14.2);
  assert.equal(expiryDate("8JAN27").toISOString(), "2027-01-08T08:00:00.000Z");
});

test("EV selection finds positive-edge condor when IV >> RV", () => {
  const c = selectCondorEV("BTC", "8JAN27", 50000, 11 / 365, chain(50000), DEFAULT_CONFIG, 0.37, 0.60);
  assert.ok(c);
  assert.ok(c!.edgeUsd > 0 && c!.score > 0);
  assert.ok(c!.creditUsd / c!.widthUsd >= 0.14);
  // When realized vol meets IV there is no premium to harvest.
  const none = selectCondorEV("BTC", "8JAN27", 50000, 11 / 365, chain(50000), DEFAULT_CONFIG, 0.75, 0.60);
  assert.ok(!none || none.edgeUsd < c!.edgeUsd);
});
