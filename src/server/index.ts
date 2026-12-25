import { serve } from "@hono/node-server";
import { Accounts } from "./accounts.ts";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { Feed, fetchLiveGames, type Game, type Quote } from "./gemini.ts";
import { GeminiOAuth } from "./oauth.ts";

const config = loadConfig();
const feed = new Feed(config.ws);
feed.start();

// ---- live games, refreshed in the background so requests never wait on Gemini ----
let games: Game[] = [];
let gamesError: string | null = null;

async function refreshGames() {
  try {
    games = await fetchLiveGames(config.rest);
    gamesError = null;
    for (const g of games) for (const m of g.markets) for (const c of m.contracts) feed.seed(c.symbol, c.bid, c.ask);
    // Keep the busiest games' winner markets streaming so their charts have history on open.
    feed.subscribe(games.slice(0, 12).flatMap((g) => g.markets[0]?.contracts.map((c) => c.symbol) ?? []));
  } catch (err) {
    gamesError = err instanceof Error ? err.message : String(err);
    console.error("game refresh failed:", gamesError);
  }
}
void refreshGames();
setInterval(refreshGames, 120_000);

const oauth = config.oauth && new GeminiOAuth(config.oauth);
const accounts = new Accounts(config, (symbol) => feed.quote(symbol), (symbols) => feed.subscribe(symbols), oauth);

feed.on("quote", (q: Quote) => {
  for (const s of accounts.all()) s.account.onQuote(q);
});
setInterval(() => {
  for (const s of accounts.all()) s.account.sweep();
}, 250);

// With an API key, open the account straight away: positions held from before a restart need watching
// even if nobody opens the page.
if (config.apiKey) await accounts.open("");

const app = createApp({ config, feed, accounts, oauth, games: () => ({ games, error: gamesError }) });
serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () =>
  console.log(`TapLine running at http://localhost:${config.port} (orders: ${config.orders})`));
