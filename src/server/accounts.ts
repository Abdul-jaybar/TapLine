import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BearerAuth, ApiKeyAuth, GeminiBroker, GeminiClient } from "./broker.ts";
import type { Config } from "./config.ts";
import { Account, DEFAULT_LIMITS, LIVE_LIMITS, PaperBroker, TapError, type Limits, type Position } from "./engine.ts";
import type { Quote } from "./gemini.ts";
import type { GeminiOAuth } from "./oauth.ts";

export type Listener = (event: string, data: unknown) => void;

export interface Session {
  account: Account;
  limits: Limits;
  listeners: Set<Listener>;
}

const PAPER_START = 10_000;

/**
 * Who is trading, and with what. A browser gets its own paper account by default; one that is
 * signed in to Gemini, or a server run with the owner's API key, gets a real one.
 */
export class Accounts {
  private sessions = new Map<string, Session>();
  private opening = new Map<string, Promise<Session>>();

  constructor(
    private config: Config,
    private quoteOf: (symbol: string) => Quote | undefined,
    private subscribe: (symbols: string[]) => void = () => {},
    private oauth?: GeminiOAuth,
    private fetchFn: typeof fetch = fetch,
  ) {}

  all() {
    return this.sessions.values();
  }

  /** `sid` names the browser's paper account; `cookie` is its Gemini sign-in, if any. */
  async open(sid: string, cookie?: string): Promise<Session> {
    if (this.config.apiKey) {
      const { key, secret } = this.config.apiKey;
      return this.real("key", new GeminiClient(this.config.rest, new ApiKeyAuth(key, secret), this.fetchFn));
    }
    if (this.oauth?.signedIn(cookie)) {
      const oauth = this.oauth;
      return this.real("oauth:" + cookie, new GeminiClient(this.config.rest, new BearerAuth(() => oauth.accessToken(cookie)), this.fetchFn));
    }
    return this.paper(sid);
  }

  /** Stop using a real account. Its open positions are on disk and come back at the next sign-in. */
  close(cookie: string) {
    this.sessions.delete("oauth:" + cookie);
  }

  private paper(sid: string): Session {
    const id = "paper:" + sid;
    let s = this.sessions.get(id);
    if (!s) this.sessions.set(id, (s = this.session(PAPER_START, new PaperBroker(this.quoteOf), DEFAULT_LIMITS)));
    return s;
  }

  private session(balance: number, broker: ConstructorParameters<typeof Account>[1], limits: Limits, after?: (a: Account) => void): Session {
    const listeners = new Set<Listener>();
    const account = new Account(balance, broker, this.quoteOf, (p, a) => {
      after?.(a);
      for (const l of listeners) l("position", { position: p, balance: a.balance });
    }, limits);
    return { account, limits, listeners };
  }

  private real(id: string, client: GeminiClient): Promise<Session> | Session {
    const open = this.sessions.get(id);
    if (open) return open;
    // Two requests can arrive before the first has finished opening the account; share the work.
    let p = this.opening.get(id);
    if (!p) {
      p = this.openReal(id, client).finally(() => this.opening.delete(id));
      this.opening.set(id, p);
    }
    return p;
  }

  private async openReal(id: string, client: GeminiClient): Promise<Session> {
    const mode = this.config.orders as "sandbox" | "live";
    if (!(await client.acceptedTerms())) {
      throw new TapError("Accept the Prediction Markets terms in your Gemini account first, then reload this page.");
    }
    const file = join(this.config.dataDir, `${mode}-${createHash("sha256").update(id).digest("hex").slice(0, 16)}.json`);
    let lastRefresh = 0;
    const s = this.session(await client.balance(), new GeminiBroker(mode, client), mode === "live" ? LIVE_LIMITS : DEFAULT_LIMITS, (a) => {
      save(file, a.positions);
      // Our own sums leave out Gemini's fees; ask for the real balance shortly after each trade.
      const mine = ++lastRefresh;
      setTimeout(async () => {
        if (mine !== lastRefresh) return;
        try { a.balance = await client.balance(); } catch { /* the next trade tries again */ }
      }, 1500).unref();
    });
    s.account.positions = load(file);
    this.subscribe(s.account.positions.filter((p) => p.status === "open").map((p) => p.symbol));
    this.sessions.set(id, s);
    return s;
  }
}

/** Real positions outlive a restart: they are still held on Gemini and still need closing. */
function save(file: string, positions: Position[]) {
  const keep = positions.filter((p) => p.status === "open").concat(positions.filter((p) => p.status !== "open").slice(-200));
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".tmp", JSON.stringify(keep), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

function load(file: string): Position[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return JSON.parse(text) as Position[]; // a damaged file must stop trading, not silently forget positions
}
