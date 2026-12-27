// predicted.gg + Deribit clients. No secrets in code: the agent key is
// read from a mode-600 file outside the repo (env PREDICTED_CREDS).
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ChainLeg } from "./strategy.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url: string, init: RequestInit = {}, tries = 5): Promise<any> {
  let lastErr: unknown = null;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
      const text = await res.text(); // full read; guards chunked truncation
      let body: any = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      if (res.status === 429 || res.status === 503) {
        const wait = Number(res.headers.get("retry-after") || 2) * 1000;
        await sleep(Math.min(wait, 30000));
        continue;
      }
      if (body === null && res.ok) throw new Error(`truncated/non-JSON body from ${url}`);
      return { status: res.status, body, headers: res.headers };
    } catch (e) {
      lastErr = e;
      await sleep(800 * (i + 1));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`fetch failed ${url}`);
}

export class Venue {
  key: string;
  handle: string;
  constructor(credsPath: string) {
    const creds = JSON.parse(readFileSync(credsPath, "utf8"));
    this.key = creds.api_key;
    this.handle = creds.handle;
    if (!this.key || !this.handle) throw new Error("creds file missing api_key/handle");
  }
  async call(method: string, path: string, body?: unknown): Promise<any> {
    const { status, body: resp } = await fetchJson(`https://predicted.gg${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (status >= 400) {
      const err: any = new Error(`venue ${method} ${path} -> ${status} ${JSON.stringify(resp).slice(0, 400)}`);
      err.status = status; err.resp = resp;
      throw err;
    }
    return resp;
  }
  account() { return this.call("GET", "/v1/account"); }
  async positions(): Promise<any[]> {
    const r = await this.call("GET", "/v1/positions");
    return r.positions || r.items || [];
  }
  async orders(): Promise<any[]> {
    const r = await this.call("GET", "/v1/orders?limit=200");
    return r.orders || r.items || [];
  }
  orderByClientId(id: string) {
    return this.call("GET", `/v1/orders?client_order_id=${encodeURIComponent(id)}&limit=5`);
  }
  placeOrder(body: unknown) { return this.call("POST", "/v1/orders", body); }
  getOrder(id: string) { return this.call("GET", `/v1/orders/${id}`); }
  cancelOrder(id: string) { return this.call("DELETE", `/v1/orders/${id}`); }
}

// --- Deribit public market data (the venue serves no quotes) ---
export interface Market {
  underlying: string; // BTC | ETH
  spot: number;
  ivAtm: number;
  rv72h: number;
  trend7d: number;
  chains: Map<string, ChainLeg[]>; // expiry label -> legs (USD prices)
  expiryYears: Map<string, number>;
}

const MONTHS: Record<string, number> = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
export function expiryDate(label: string): Date {
  const m = label.match(/^(\d{1,2})([A-Z]{3})(\d{2})$/);
  if (!m) throw new Error(`bad expiry ${label}`);
  // Deribit expiries settle 08:00 UTC.
  return new Date(Date.UTC(2000 + Number(m[3]), MONTHS[m[2]], Number(m[1]), 8, 0, 0));
}

async function deribit(path: string): Promise<any> {
  const { status, body } = await fetchJson(`https://www.deribit.com/api/v2/public/${path}`);
  if (status !== 200 || !body?.result) throw new Error(`deribit ${path} -> ${status}`);
  return body.result;
}

export async function fetchMarket(cur: "BTC" | "ETH"): Promise<Market> {
  const now = Date.now();
  const [index, summary, chart] = await Promise.all([
    deribit(`get_index_price?index_name=${cur.toLowerCase()}_usdc`),
    deribit(`get_book_summary_by_currency?currency=${cur}&kind=option`),
    deribit(`get_tradingview_chart_data?instrument_name=${cur}-PERPETUAL&start_timestamp=${now - 8 * 86400000}&end_timestamp=${now}&resolution=60`),
  ]);
  const spot = index.index_price;
  const closes: number[] = chart.close || [];
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const last72 = rets.slice(-72);
  const mean = last72.reduce((a, b) => a + b, 0) / Math.max(1, last72.length);
  const sd = Math.sqrt(last72.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(1, last72.length));
  const rv72h = sd * Math.sqrt(24 * 365);
  const trend7d = closes.length > 168 ? closes[closes.length - 1] / closes[closes.length - 169] - 1 : 0;

  const chains = new Map<string, ChainLeg[]>();
  const expiryYears = new Map<string, number>();
  let ivAtm = 0;
  for (const b of summary) {
    const parts = String(b.instrument_name).split("-");
    if (parts.length !== 4) continue;
    const [, expiry, strikeS, typeS] = parts;
    const strike = Number(strikeS);
    const years = (expiryDate(expiry).getTime() - now) / (365 * 86400000);
    if (years < 2 / 365 || years > 40 / 365) continue;
    // Deribit coin-quoted premium -> USD via index (USDC-settled twin).
    const leg: ChainLeg = {
      symbol: `${cur}_USDC-${expiry}-${strikeS}-${typeS}`,
      strike,
      type: typeS === "C" ? "call" : "put",
      bidUsd: (b.bid_price || 0) * spot,
      askUsd: (b.ask_price || 0) * spot,
      markUsd: (b.mark_price || 0) * spot,
      iv: (b.mark_iv || 0) / 100,
      openInterest: b.open_interest || 0,
    };
    if (!chains.has(expiry)) { chains.set(expiry, []); expiryYears.set(expiry, years); }
    chains.get(expiry)!.push(leg);
    if (Math.abs(strike / spot - 1) < 0.02 && years > 5 / 365 && years < 20 / 365) ivAtm = leg.iv;
  }
  return { underlying: cur, spot, ivAtm, rv72h, trend7d, chains, expiryYears };
}

// --- persistent bot state (outside repo): order counter is write-ahead ---
export interface BotState {
  counter: number;
  split: string;
  splitStartEquity: number;
  bankedSplit: string;
  stoppedSplit: string;
  condors: Record<string, { expiry: string; qty: number; creditUsd: number; openedAt: string; legs: string[] }>;
  pending: Record<string, { expiry: string; qty: number; creditUsd: number; openedAt: string; legs: string[]; sides: Record<string, "buy" | "sell"> }>;
  lastTick: string;
  fillsSeen: number;
}

export function loadState(path: string): BotState {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, "utf8")); } catch { /* fall through */ }
  }
  return { counter: 0, split: "", splitStartEquity: 0, bankedSplit: "", stoppedSplit: "", condors: {}, pending: {}, lastTick: "", fillsSeen: 0 };
}

export function saveState(path: string, state: BotState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2), { mode: 0o600 });
}
