import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import type { Accounts, Listener } from "./accounts.ts";
import type { Config } from "./config.ts";
import { TapError } from "./engine.ts";
import type { Feed, Game, Move, Quote } from "./gemini.ts";
import { GeminiOAuth } from "./oauth.ts";

export interface AppDeps {
  config: Config;
  feed: Feed;
  accounts: Accounts;
  oauth?: GeminiOAuth;
  games: () => { games: Game[]; error: string | null };
}

const COOKIE = "tapline_auth";

export function createApp({ config, feed, accounts, oauth, games }: AppDeps) {
  const SESSION_ID = /^[a-zA-Z0-9_-]{8,64}$/;
  const SYMBOL = /^GEMI-[A-Z0-9-]{3,80}$/;
  const knownContract = (symbol: string) => {
    for (const g of games().games) for (const m of g.markets) for (const c of m.contracts) if (c.symbol === symbol) return c;
    return undefined;
  };

  /** The contracts of a game whose moves we stream as live activity, main markets first. */
  function gameContracts(gameId: string, cap = 160) {
    const g = games().games.find((x) => x.id === gameId);
    const out = new Map<string, { market: string; label: string }>();
    for (const m of g?.markets ?? []) {
      for (const c of m.contracts) {
        if (out.size >= cap) break;
        if (c.bid !== null || c.ask !== null) out.set(c.symbol, { market: m.name, label: c.label });
      }
    }
    return out;
  }

  const app = new Hono();

  app.onError((err, c) => {
    // A body that isn't JSON is the caller's mistake, not the server's.
    if (err instanceof SyntaxError) return c.json({ error: "bad request" }, 400);
    console.error(err);
    return c.json({ error: "something went wrong" }, 500);
  });

  app.get("/api/games", (c) => {
    const { games: list, error } = games();
    return c.json({ games: list, error: list.length ? null : error, loading: !list.length && !error });
  });

  // ---- who is asking ----
  const secure = config.oauth?.redirectUri.startsWith("https:") ?? false;
  const session = (c: Context, sid: string) => accounts.open(sid, getCookie(c, COOKIE));

  /** Another site must not be able to trade or sign out through a visitor's cookie. */
  app.use("/api/*", async (c, next) => {
    // With the owner's API key there is no sign-in, so also refuse a web address pointed at this computer.
    const host = c.req.header("host") ?? "";
    if (config.apiKey && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return c.json({ error: "open TapLine at localhost" }, 403);
    if (c.req.method !== "GET") {
      const origin = c.req.header("origin");
      if (origin && origin !== `http://${host}` && origin !== `https://${host}`) return c.json({ error: "wrong origin" }, 403);
      if (!c.req.header("content-type")?.startsWith("application/json")) return c.json({ error: "bad request" }, 415);
    }
    await next();
  });

  if (oauth) {
    app.get("/auth/login", (c) => {
      // A fresh browser gets a cookie; one that has signed in before keeps it, so its open positions come back.
      const cookie = getCookie(c, COOKIE) ?? GeminiOAuth.newCookie();
      setCookie(c, COOKIE, cookie, { httpOnly: true, sameSite: "Lax", secure, path: "/", maxAge: 90 * 86400 });
      return c.redirect(oauth.begin(cookie));
    });
    app.get("/auth/callback", async (c) => {
      try {
        await oauth.finish(getCookie(c, COOKIE), c.req.query("state"), c.req.query("code"));
        return c.redirect("/?signin=ok");
      } catch (err) {
        console.error("sign-in failed:", err instanceof Error ? err.message : err);
        return c.redirect("/?signin=failed");
      }
    });
    app.post("/api/signout", async (c) => {
      const cookie = getCookie(c, COOKIE);
      if (oauth.signedIn(cookie)) {
        const { account } = await session(c, "");
        const open = account.positions.filter((p) => p.status === "open").length;
        // Signed out, TapLine can't sell for them any more.
        if (open) return c.json({ error: `Close your ${open} open ${open === 1 ? "position" : "positions"} first.` }, 409);
        accounts.close(cookie);
        await oauth.signOut(cookie);
      }
      return c.json({ ok: true });
    });
  }

  app.get("/api/account", async (c) => {
    const sid = c.req.query("sid") ?? "";
    if (!SESSION_ID.test(sid)) return c.json({ error: "bad session" }, 400);
    const signIn = oauth ? (oauth.signedIn(getCookie(c, COOKIE)) ? "in" : "out") : null;
    try {
      const { account, limits } = await session(c, sid);
      return c.json({
        mode: account.mode, balance: account.balance, limits, positions: account.positions.slice(-200),
        halted: account.halted, signIn, orders: config.orders,
      });
    } catch (err) {
      console.error("account:", err instanceof Error ? err.message : err);
      return c.json({ error: err instanceof TapError ? err.message : "Couldn't open your Gemini account. Please try again.", signIn, orders: config.orders }, 502);
    }
  });

  app.post("/api/tap", async (c) => {
    const b = await c.req.json<{ sid?: string; symbol?: string; lo?: number; hi?: number; deadline?: number; amount?: number; mode?: string; maxCost?: number }>();
    if (!SESSION_ID.test(b.sid ?? "")) return c.json({ error: "bad session" }, 400);
    const contract = SYMBOL.test(b.symbol ?? "") ? knownContract(b.symbol!) : undefined;
    if (!contract) return c.json({ error: "unknown contract" }, 400);
    if (![b.lo, b.hi, b.deadline, b.amount].every((n) => typeof n === "number" && Number.isFinite(n))) {
      return c.json({ error: "bad request" }, 400);
    }
    try {
      const position = await (await session(c, b.sid!)).account.tap({
        symbol: contract.symbol,
        label: contract.label,
        lo: b.lo!,
        hi: b.hi!,
        deadline: b.deadline!,
        amount: b.amount!,
        mode: b.mode === "size" ? "size" : "win",
        maxCost: typeof b.maxCost === "number" && Number.isFinite(b.maxCost) ? b.maxCost : undefined,
      });
      return c.json({ position });
    } catch (err) {
      if (err instanceof TapError) return c.json({ error: err.message }, 409);
      console.error(err);
      return c.json({ error: "order failed" }, 500);
    }
  });

  app.post("/api/close", async (c) => {
    const b = await c.req.json<{ sid?: string; id?: string }>();
    if (!SESSION_ID.test(b.sid ?? "") || typeof b.id !== "string") return c.json({ error: "bad request" }, 400);
    try {
      return c.json({ position: await (await session(c, b.sid!)).account.close(b.id) });
    } catch (err) {
      return c.json({ error: err instanceof TapError ? err.message : "close failed" }, 409);
    }
  });

  /** Live quotes for one contract plus this session's position updates. */
  app.get("/api/stream", async (c) => {
    const sid = c.req.query("sid") ?? "";
    const symbol = c.req.query("symbol") ?? "";
    if (!SESSION_ID.test(sid) || !SYMBOL.test(symbol) || !knownContract(symbol)) return c.json({ error: "bad request" }, 400);
    let who;
    try {
      who = await session(c, sid);
    } catch {
      return c.json({ error: "account unavailable" }, 502);
    }
    feed.subscribe([symbol]);
    // Every real price move anywhere in this game, so the screen shows the game's action.
    const activity = gameContracts(c.req.query("game") ?? "");
    feed.subscribe([...activity.keys()]);

    return streamSSE(c, async (stream) => {
      const send = (event: string, data: unknown) => void stream.writeSSE({ event, data: JSON.stringify(data) }).catch(() => {});
      send("history", { symbol, ticks: feed.ticks(symbol, Date.now() - 30 * 60_000), now: Date.now() });
      const onQuote = (q: Quote) => {
        if (q.symbol === symbol) send("quote", { t: q.t, bid: q.bid, ask: q.ask, bidSize: q.bidSize, askSize: q.askSize });
      };
      const onMove = (m: Move) => {
        const info = activity.get(m.symbol);
        if (info) send("move", { ...m, ...info });
      };
      const onPosition: Listener = (event, data) => send(event, data);
      feed.on("quote", onQuote);
      feed.on("move", onMove);
      who.listeners.add(onPosition);
      const beat = setInterval(() => send("ping", { now: Date.now(), feed: feed.connected }), 5000);
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(beat);
      feed.off("quote", onQuote);
      feed.off("move", onMove);
      who.listeners.delete(onPosition);
    });
  });

  app.use("/*", serveStatic({ root: "./public" }));
  return app;
}
