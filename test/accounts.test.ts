import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Accounts } from "../src/server/accounts.ts";
import { loadConfig, LIVE_PHRASE } from "../src/server/config.ts";
import type { Quote } from "../src/server/gemini.ts";
import { GeminiOAuth, SCOPES } from "../src/server/oauth.ts";
import { fakeGemini, KEY, SECRET } from "./fake-gemini.ts";

const SYM = "GEMI-NFL-2611151800-KC-ATL-M-KC";
const quoteOf = (): Quote => ({ symbol: SYM, bid: 0.5, ask: 0.52, bidSize: 1, askSize: 1, t: Date.now() });
const tap = () => ({ symbol: SYM, label: "KC", lo: 0.56, hi: 0.57, deadline: Date.now() + 30_000, amount: 5.2, mode: "size" as const });
const tmp = () => mkdtempSync(join(tmpdir(), "tapline-"));

// ---------- config ----------
test("with no settings, orders are paper", () => {
  const c = loadConfig({});
  assert.equal(c.orders, "paper");
  assert.equal(c.rest, "https://api.gemini.com");
  assert.equal(c.apiKey ?? c.oauth, undefined);
});

test("keys alone never switch on real orders", () => {
  const c = loadConfig({ GEMINI_API_KEY: "k", GEMINI_API_SECRET: "s" });
  assert.equal(c.orders, "paper");
  assert.equal(c.apiKey, undefined);
});

test("live needs the exact confirmation; sandbox uses Gemini's test exchange", () => {
  const keys = { GEMINI_API_KEY: "k", GEMINI_API_SECRET: "s" };
  assert.throws(() => loadConfig({ TAPLINE_ORDERS: "live", ...keys }), /real money/);
  assert.throws(() => loadConfig({ TAPLINE_ORDERS: "live", TAPLINE_LIVE_CONFIRMATION: "yes", ...keys }), /real money/);
  assert.equal(loadConfig({ TAPLINE_ORDERS: "live", TAPLINE_LIVE_CONFIRMATION: LIVE_PHRASE, ...keys }).rest, "https://api.gemini.com");
  assert.equal(loadConfig({ TAPLINE_ORDERS: "sandbox", ...keys }).rest, "https://api.sandbox.gemini.com");
  assert.throws(() => loadConfig({ TAPLINE_ORDERS: "sandbox" }), /needs GEMINI_API_KEY/);
  assert.throws(() => loadConfig({ TAPLINE_ORDERS: "real" }), /must be paper/);
});

test("a server holding the owner's key stays on this computer", () => {
  const keys = { TAPLINE_ORDERS: "sandbox", GEMINI_API_KEY: "k", GEMINI_API_SECRET: "s" };
  assert.equal(loadConfig(keys).host, "127.0.0.1");
  assert.throws(() => loadConfig({ ...keys, HOST: "0.0.0.0" }), /must stay on this computer/);
});

// ---------- sign-in ----------
const settings = (exchange: string, clientSecret?: string) => ({ clientId: "app", clientSecret, redirectUri: "http://localhost:8787/auth/callback", exchange });
const stateOf = (url: string) => new URL(url).searchParams.get("state")!;

test("signing in: public clients prove themselves with PKCE", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const oauth = new GeminiOAuth(settings(gemini.url));
  const url = new URL(oauth.begin("cookie-a"));
  assert.equal(url.pathname, "/auth");
  assert.equal(url.searchParams.get("scope"), SCOPES.join(","));
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  await oauth.finish("cookie-a", stateOf(url.href), "code-1");
  assert.ok(oauth.signedIn("cookie-a"));
  const sent = gemini.state.tokenCalls[0]!;
  assert.equal(sent.grant_type, "authorization_code");
  assert.ok(sent.code_verifier!.length >= 43 && !("client_secret" in sent));
});

test("signing in: confidential clients send their secret and no verifier", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const oauth = new GeminiOAuth(settings(gemini.url, "shh"));
  const url = oauth.begin("c");
  assert.equal(new URL(url).searchParams.get("code_challenge"), null);
  await oauth.finish("c", stateOf(url), "code");
  assert.equal(gemini.state.tokenCalls[0]!.client_secret, "shh");
  assert.ok(!("code_verifier" in gemini.state.tokenCalls[0]!));
});

test("a sign-in answer only works once, in time, in the browser that asked", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  let now = 1_000_000;
  const oauth = new GeminiOAuth(settings(gemini.url), fetch, () => now);
  const s1 = stateOf(oauth.begin("mine"));
  await assert.rejects(oauth.finish("someone-else", s1, "code"), /expired/);
  await assert.rejects(oauth.finish("mine", s1, "code"), /expired/, "a used state is gone");
  await assert.rejects(oauth.finish("mine", "made-up", "code"), /expired/);
  const s2 = stateOf(oauth.begin("mine"));
  now += 11 * 60_000;
  await assert.rejects(oauth.finish("mine", s2, "code"), /expired/);
  assert.equal(gemini.state.tokenCalls.length, 0);
});

test("tokens refresh once even when many requests need them, and a refused refresh signs out", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  let now = 1_000_000;
  const oauth = new GeminiOAuth(settings(gemini.url), fetch, () => now);
  await oauth.finish("c", stateOf(oauth.begin("c")), "code");
  assert.equal(await oauth.accessToken("c"), "access-1");
  now += 86_399_000;
  const got = await Promise.all([1, 2, 3].map(() => oauth.accessToken("c")));
  assert.deepEqual(got, ["access-2", "access-2", "access-2"]);
  assert.equal(gemini.state.tokenCalls.length, 2);
  now += 86_399_000;
  gemini.state.refreshWorks = false;
  await assert.rejects(oauth.accessToken("c"));
  assert.equal(oauth.signedIn("c"), false);
});

// ---------- accounts ----------
const keyConfig = (url: string, dataDir: string) => loadConfig({ TAPLINE_ORDERS: "sandbox", GEMINI_API_KEY: KEY, GEMINI_API_SECRET: SECRET, GEMINI_BASE_URL: url, TAPLINE_DATA_DIR: dataDir });

test("by default each browser has its own paper account", async () => {
  const accounts = new Accounts(loadConfig({}), quoteOf);
  const a = await accounts.open("browser-a"), b = await accounts.open("browser-b");
  assert.equal(a.account.mode, "paper");
  await a.account.tap(tap());
  assert.equal(b.account.balance, 10_000);
  assert.equal((await accounts.open("browser-a")).account.positions.length, 1);
});

test("signed-in browsers trade their own Gemini account, others stay on paper", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const config = loadConfig({ TAPLINE_ORDERS: "sandbox", GEMINI_CLIENT_ID: "app", GEMINI_BASE_URL: gemini.url, GEMINI_EXCHANGE_URL: gemini.url, TAPLINE_DATA_DIR: tmp() });
  const oauth = new GeminiOAuth(config.oauth!);
  const accounts = new Accounts(config, quoteOf, () => {}, oauth);
  assert.equal((await accounts.open("browser-a", "cookie")).account.mode, "paper");
  await oauth.finish("cookie", stateOf(oauth.begin("cookie")), "code");
  const [s, same] = await Promise.all([accounts.open("browser-a", "cookie"), accounts.open("browser-a", "cookie")]);
  assert.equal(s, same);
  assert.equal(s.account.mode, "sandbox");
  assert.equal(s.account.balance, 500);
  assert.equal((await accounts.open("browser-a", "forged")).account.mode, "paper");
});

test("TapLine never accepts Gemini's terms for anyone", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  gemini.state.acceptedTerms = false;
  await assert.rejects(new Accounts(keyConfig(gemini.url, tmp()), quoteOf).open(""), /Accept the Prediction Markets terms/);
  assert.ok(!gemini.state.requests.some((r) => r.path.endsWith("/accept")));
});

test("open real positions survive a restart, privately, and start streaming again", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const dir = tmp(), config = keyConfig(gemini.url, dir);
  await (await new Accounts(config, quoteOf).open("")).account.tap(tap());
  const [file] = readdirSync(dir);
  assert.equal(statSync(join(dir, file!)).mode & 0o077, 0, "only the owner can read it");
  assert.ok(!readFileSync(join(dir, file!), "utf8").includes(SECRET));
  const watched: string[] = [];
  const again = await new Accounts(config, quoteOf, (s) => watched.push(...s)).open("");
  assert.equal(again.account.positions[0]!.status, "open");
  assert.deepEqual(watched, [SYM]);
});

test("a damaged positions file stops the account instead of forgetting what it holds", async (t) => {
  const gemini = await fakeGemini(); t.after(gemini.close);
  const dir = tmp(), config = keyConfig(gemini.url, dir);
  await (await new Accounts(config, quoteOf).open("")).account.tap(tap());
  writeFileSync(join(dir, readdirSync(dir)[0]!), "{oops");
  await assert.rejects(new Accounts(config, quoteOf).open(""), SyntaxError);
});
