import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { ApiKeyAuth, GeminiBroker, GeminiClient } from "../src/server/broker.ts";
import { Account, LIVE_LIMITS, TapError, UnknownFillError } from "../src/server/engine.ts";
import type { Quote } from "../src/server/gemini.ts";
import { fakeGemini, KEY, SECRET } from "./fake-gemini.ts";

const SYM = "GEMI-NFL-2611151800-KC-ATL-M-KC";
let gemini = await fakeGemini();
let client: GeminiClient, broker: GeminiBroker;
beforeEach(async () => {
  await gemini.close();
  gemini = await fakeGemini();
  client = new GeminiClient(gemini.url, new ApiKeyAuth(KEY, SECRET));
  broker = new GeminiBroker("sandbox", client, 3, 5);
});
after(() => gemini.close());

const quote = (bid: number | null, ask: number | null, t = Date.now()): Quote => ({ symbol: SYM, bid, ask, bidSize: 10, askSize: 10, t });

function liveAccount(balance = 500) {
  let q = quote(0.5, 0.52);
  const account = new Account(balance, broker, () => q, () => {}, LIVE_LIMITS);
  return {
    account,
    /** Move the market and let everything it triggers finish. */
    async move(bid: number | null, ask: number | null, times = 1) {
      q = quote(bid, ask);
      for (let i = 0; i < times; i++) account.onQuote(q);
      await account.idle();
      await new Promise((r) => setImmediate(r));
    },
  };
}
const tapUp = (deadline = Date.now() + 30_000) => ({ symbol: SYM, label: "KC", lo: 0.56, hi: 0.57, deadline, amount: 5.2, mode: "size" as const });

test("orders are signed, immediate-or-cancel limits in Gemini's format", async () => {
  const fill = await broker.buy(SYM, "yes", 10, 0.52);
  assert.deepEqual(fill, { quantity: 10, price: 0.52 });
  const { nonce, ...order } = gemini.sent()[0]!;
  assert.ok(Number(nonce) > 0);
  assert.deepEqual(order, {
    request: "/v1/prediction-markets/order", symbol: SYM, side: "buy", outcome: "yes", orderType: "limit",
    timeInForce: "immediate-or-cancel", quantity: "10.00", price: "0.52",
  });
});

test("a better price than the limit is passed on", async () => {
  gemini.state.next.push({ price: 0.505 });
  assert.equal((await broker.buy(SYM, "no", 4, 0.52)).price, 0.505);
});

test("nonces rise even within one millisecond", async () => {
  await Promise.all(Array.from({ length: 5 }, async () => client.balance().catch(() => 0)));
  const auth = new ApiKeyAuth(KEY, SECRET);
  const nonces: number[] = [];
  for (let i = 0; i < 50; i++) nonces.push(Number(JSON.parse(Buffer.from((await auth.headers("/x", {}))["X-GEMINI-PAYLOAD"]!, "base64").toString()).nonce));
  assert.ok(nonces.every((n, i) => i === 0 || n > nonces[i - 1]!));
});

test("nothing filled, or refused by Gemini, is a TapError with a plain reason", async () => {
  gemini.state.next.push({ fill: 0 }, { reject: { status: 400, reason: "InsufficientFunds" } }, { reject: { status: 422, reason: "MarketClosed" } });
  await assert.rejects(broker.buy(SYM, "yes", 1, 0.52), new TapError("price moved, tap again"));
  await assert.rejects(broker.buy(SYM, "yes", 1, 0.52), new TapError("not enough money in your Gemini account"));
  await assert.rejects(broker.buy(SYM, "yes", 1, 0.52), new TapError("Gemini says MarketClosed"));
  assert.equal(gemini.sent().length, 3, "a refused order must not be sent again");
});

test("a lost reply is looked up, never re-sent", async () => {
  gemini.state.next.push({ loseReply: true, price: 0.51 });
  assert.deepEqual(await broker.buy(SYM, "yes", 3, 0.52), { quantity: 3, price: 0.51 });
  assert.equal(gemini.sent().length, 1);
});

test("an identical earlier order is not mistaken for the lost one", async () => {
  await broker.buy(SYM, "yes", 3, 0.52);
  gemini.state.next.push({ loseOrder: true });
  await assert.rejects(broker.buy(SYM, "yes", 3, 0.52), UnknownFillError);
});

test("an unknown buy stops the account taking more taps", async () => {
  const { account } = liveAccount();
  gemini.state.next.push({ loseOrder: true });
  await assert.rejects(account.tap(tapUp()), /didn't confirm/);
  await assert.rejects(account.tap(tapUp()), /didn't confirm/);
  assert.equal(gemini.sent().length, 1);
  assert.equal(account.balance, 500);
});

test("a burst of quotes at the target sells once", async () => {
  const { account, move } = liveAccount();
  const p = await account.tap(tapUp());
  await move(0.57, 0.59, 25);
  assert.equal(p.status, "won");
  assert.deepEqual(gemini.sent().map((o) => o.side), ["buy", "sell"]);
  assert.equal(p.exit, 0.56);
  assert.equal(p.pnl, 0.4);
});

test("a sell that fills in parts keeps the rest open until it is sold", async () => {
  const { account, move } = liveAccount();
  const p = await account.tap(tapUp()); // 10 contracts at 52¢
  gemini.state.next.push({ fill: 4 });
  await move(0.56, 0.58);
  assert.equal(p.status, "open");
  assert.equal(p.sold, 4);
  assert.equal(account.exposure(), 3.12);
  await move(0.56, 0.58);
  assert.equal(p.status, "won");
  assert.deepEqual(gemini.sent().map((o) => o.quantity), ["10.00", "10.00", "6.00"]);
  assert.equal(p.pnl, 0.4);
  assert.equal(account.balance, 500.4);
});

test("an unconfirmed sell is checked against what Gemini holds before selling again", async () => {
  const { account, move } = liveAccount();
  const p = await account.tap(tapUp());
  gemini.state.next.push({ loseOrder: true });
  await move(0.56, 0.58);
  assert.equal(p.status, "open");
  assert.equal(p.unsure, 0.56);
  gemini.state.positions = []; // Gemini holds nothing: it did sell
  await move(0.56, 0.58);
  assert.equal(p.status, "won");
  assert.equal(gemini.sent().length, 2, "sold once, not twice");
});

test("an unconfirmed sell that never happened is sent again", async () => {
  const { account, move } = liveAccount();
  const p = await account.tap(tapUp());
  gemini.state.next.push({ loseOrder: true });
  await move(0.56, 0.58);
  gemini.state.positions = [{ symbol: SYM, outcome: "yes", totalQuantity: "10" }];
  await move(0.56, 0.58);
  assert.equal(p.status, "won");
  assert.equal(gemini.sent().length, 3);
});

test("a timed-out position sells for whatever is bid, at Gemini's lowest price", async () => {
  const { account } = liveAccount();
  const p = await account.tap(tapUp(Date.now() + 3_050));
  gemini.state.next.push({ price: 0.49 });
  account.sweep(p.deadline + 1);
  await account.idle();
  assert.equal(gemini.sent()[1]!.price, "0.01");
  assert.equal(p.status, "expired");
  assert.equal(p.pnl, -0.3);
});

test("real money has tighter limits", async () => {
  const { account } = liveAccount(100_000);
  await assert.rejects(account.tap({ ...tapUp(), amount: 26 }), /\$25/);
  await assert.rejects(account.tap({ ...tapUp(), mode: "win", amount: 10 }), /max per square/);
});
