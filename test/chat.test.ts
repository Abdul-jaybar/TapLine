import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-expect-error browser modules are plain JavaScript
import { clean, floodGate, review, reviewName } from "../public/moderate.js";
// @ts-expect-error browser modules are plain JavaScript
import { inGame, rank, readScore, scoreFor } from "../public/scores.js";

test("ordinary chat goes through untouched", () => {
  for (const s of ["KC by 7, easy", "who else is on the over?", "Scunthorpe assassin classic cocktail", "3-1 up at 12:45, 100% going to 70¢", "a b testing", "I c u", "essex vs sussex", "Dickens would've loved this"]) {
    assert.deepEqual(review(s), { ok: true, text: s });
  }
});

test("swearing is starred out, however it is spelled", () => {
  for (const s of ["shit", "SHIT", "sh1t", "$hit", "shiiiit", "s.h.i.t", "s h i t", "shits"]) {
    const r = review(`oh ${s} no`);
    assert.ok(r.ok && /^oh \S\*+ no$/.test(r.text), `${s} -> ${r.text}`);
  }
});

test("links, emails and phone numbers are refused", () => {
  for (const s of ["join https://evil.example/x", "www.free-money.biz", "tapline-bonus.com now", "bonus . xyz", "me@example.com", "text 519 555 0100 00", "+1 (519) 555-0100"]) {
    assert.equal(review(s).ok, false, s);
  }
});

test("names must be clean, short and printable", () => {
  assert.equal(reviewName("  Quick\u202eOtter55 ", 16), "Quick Otter55");
  assert.equal(reviewName("<b>bold</b>", 16), "bboldb");
  assert.equal(reviewName("sh1t", 16), "");
  assert.equal(reviewName("evil.com", 16), "");
  assert.equal(clean("a\u0000b\n\nc", 10), "a b c");
});

test("one person can't flood or repeat; others are unaffected", () => {
  const gate = floodGate({ max: 3, windowMs: 1000 });
  assert.deepEqual([1, 2, 3, 4].map((n) => gate("a", "m" + n, 100)), [true, true, true, false]);
  assert.ok(gate("b", "hi", 100));
  assert.equal(gate("b", "hi", 200), false);
  assert.ok(gate("a", "later", 1200));
});

const GAME = "NFL-2611151800-KC-ATL";
const pos = (status: string, pnl: number, symbol = `GEMI-${GAME}-M-KC`) => ({ status, pnl, symbol });

test("a score covers this game's settled squares only", () => {
  assert.ok(!inGame("GEMI-NFL-2611151800-KC-ATLX-M-KC", GAME));
  const s = scoreFor([pos("won", 5), pos("won", 5.01), pos("expired", -2), pos("closed", 1), pos("open", 0), pos("won", 99, "GEMI-NBA-2611151800-LAL-BOS-M-LAL")], GAME);
  assert.deepEqual(s, { pnl: 9.01, hits: 2, decided: 3 });
});

test("impossible scores from other browsers are dropped", () => {
  assert.deepEqual(readScore({ pnl: 5, hits: 1, decided: 2, extra: "x" }), { pnl: 5, hits: 1, decided: 2 });
  for (const s of [null, "x", {}, { pnl: Infinity, hits: 1, decided: 1 }, { pnl: 1e9, hits: 1, decided: 1 }, { pnl: 1, hits: 3, decided: 2 }, { pnl: 1, hits: -1, decided: 2 }, { pnl: "9", hits: 1, decided: 2 }]) {
    assert.equal(readScore(s), null);
  }
});

test("ranking: by profit or hit rate, ties share a place, beginners sit out the hit rate", () => {
  const p = (name: string, pnl: number, hits: number, decided: number) => ({ id: name, name, score: { pnl, hits, decided } });
  const people = [p("A", 10, 1, 2), p("B", 30, 3, 6), p("C", 30, 6, 10), { id: "D", name: "D", score: null }, p("E", 0, 0, 0)];
  assert.deepEqual(rank(people, "pnl").map((r: any) => [r.place, r.name]), [[1, "C"], [1, "B"], [3, "A"]]);
  assert.deepEqual(rank(people, "rate").map((r: any) => [r.place, r.name, r.rate]), [[1, "C", 0.6], [2, "B", 0.5], [3, "A", null]]);
});
