import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Accounts } from "../src/server/accounts.ts";
import { createApp } from "../src/server/app.ts";
import { loadConfig } from "../src/server/config.ts";
import { Feed, type Game } from "../src/server/gemini.ts";
import { GeminiOAuth } from "../src/server/oauth.ts";
import { fakeGemini, KEY, SECRET } from "./fake-gemini.ts";

const SYM = "GEMI-NFL-2611151800-KC-ATL-M-KC";
const SID = "session-0001";
const GAMES: Game[] = [{
  id: "g1", title: "KC at ATL", league: "NFL", volume24h: 1,
  markets: [{ ticker: "M", name: "Winner", volume24h: 1, contracts: [{ symbol: SYM, label: "KC", bid: 0.5, ask: 0.52 }] }],
}];

/** The whole server, minus the network: the feed is seeded by hand and never connects. */
function server(env: Record<string, string> = {}) {
  const config = loadConfig({ TAPLINE_DATA_DIR: mkdtempSync(join(tmpdir(), "tapline-")), ...env });
  const feed = new Feed(config.ws);
  feed.seed(SYM, 0.5, 0.52);
  const oauth = config.oauth && new GeminiOAuth(config.oauth);
  const accounts = new Accounts(config, (s) => feed.quote(s), (s) => feed.subscribe(s), oauth);
  const app = createApp({ config, feed, accounts, oauth, games: () => ({ games: GAMES, error: null }) });
  const get = (path: string, headers: Record<string, string> = {}) => app.request(path, { headers: { host: "localhost:8787", ...headers } });
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method: "POST",
    headers: { host: "localhost:8787", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { feed, get, post };
}
const tap = () => ({ sid: SID, symbol: SYM, lo: 0.56, hi: 0.57, deadline: Date.now() + 30_000, amount: 5.2, mode: "size" });
const body = async (r: Response) => await r.json() as any;

test("paper: tap, see the position, close it", async () => {
  const s = server();
  assert.equal((await body(await s.get("/api/games"))).games[0].id, "g1");
  const tapped = await s.post("/api/tap", tap());
  assert.equal(tapped.status, 200);
  const { position } = await body(tapped);
  const account = await body(await s.get(`/api/account?sid=${SID}`));
  assert.equal(account.mode, "paper");
  assert.equal(account.signIn, null);
  assert.deepEqual(account.positions.map((p: { id: string }) => p.id), [position.id]);
  assert.equal((await body(await s.post("/api/close", { sid: SID, id: position.id }))).position.status, "closed");
  assert.equal((await body(await s.get("/api/account?sid=someone-else"))).positions.length, 0);
});

test("nonsense is refused, never a crash", async () => {
  const s = server();
  assert.equal((await s.post("/api/tap", "{not json")).status, 400);
  assert.equal((await s.post("/api/tap", { ...tap(), sid: "x" })).status, 400);
  assert.equal((await s.post("/api/tap", { ...tap(), symbol: "GEMI-NOT-REAL" })).status, 400);
  assert.equal((await s.post("/api/tap", { ...tap(), amount: "lots" })).status, 400);
  assert.equal((await s.post("/api/close", { sid: SID, id: "nope" })).status, 409);
  assert.equal((await s.get("/api/stream?sid=x&symbol=y")).status, 400);
});

test("another site can't place orders through a visitor's browser", async () => {
  const s = server();
  assert.equal((await s.post("/api/tap", tap(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await s.post("/api/tap", JSON.stringify(tap()), { "content-type": "text/plain" })).status, 415);
  assert.equal((await s.post("/api/tap", tap(), { origin: "http://localhost:8787" })).status, 200);
});

test("with the owner's key, orders reach Gemini and only from this computer", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const s = server({ TAPLINE_ORDERS: "sandbox", GEMINI_API_KEY: KEY, GEMINI_API_SECRET: SECRET, GEMINI_BASE_URL: gemini.url });
  assert.equal((await s.get(`/api/account?sid=${SID}`, { host: "rebound.example" })).status, 403);
  assert.equal((await body(await s.get(`/api/account?sid=${SID}`))).balance, 500);
  assert.equal((await s.post("/api/tap", tap())).status, 200);
  assert.equal(gemini.sent().length, 1);
});

test("signing in with Gemini, trading, and signing out", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const s = server({ TAPLINE_ORDERS: "sandbox", GEMINI_CLIENT_ID: "app", GEMINI_BASE_URL: gemini.url, GEMINI_EXCHANGE_URL: gemini.url });
  assert.equal((await body(await s.get(`/api/account?sid=${SID}`))).signIn, "out");

  const login = await s.get("/auth/login");
  assert.equal(login.status, 302);
  const set = login.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  const cookie = set.split(";")[0]!;
  const state = new URL(login.headers.get("location")!).searchParams.get("state");

  assert.equal((await s.get(`/auth/callback?state=${state}&code=c`)).headers.get("location"), "/?signin=failed", "a browser that didn't ask");
  const again = await s.get("/auth/login", { cookie });
  const state2 = new URL(again.headers.get("location")!).searchParams.get("state");
  assert.equal((await s.get(`/auth/callback?state=${state2}&code=c`, { cookie })).headers.get("location"), "/?signin=ok");
  assert.equal((await body(await s.get(`/api/account?sid=${SID}`, { cookie }))).signIn, "in");

  const { position } = await body(await s.post("/api/tap", tap(), { cookie }));
  assert.equal(gemini.sent().length, 1);
  assert.equal((await s.post("/api/signout", {}, { cookie })).status, 409, "an open position would be left with nobody to sell it");
  await s.post("/api/close", { sid: SID, id: position.id }, { cookie });
  assert.equal((await s.post("/api/signout", {}, { cookie })).status, 200);
  assert.equal((await body(await s.get(`/api/account?sid=${SID}`, { cookie }))).signIn, "out");
});

test("the stream sends history, then live prices", async () => {
  const s = server();
  const res = await s.get(`/api/stream?sid=${SID}&symbol=${SYM}&game=g1`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /event: history/);
  s.feed.emit("quote", { symbol: SYM, bid: 0.51, ask: 0.53, bidSize: 1, askSize: 1, t: Date.now() });
  let seen = "";
  while (!seen.includes("event: quote")) seen += (await reader.read()).value;
  assert.match(seen, /"bid":0.51/);
  await reader.cancel();
});
