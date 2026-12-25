import { createHmac } from "node:crypto";
import { TapError, UnknownFillError, type AccountMode, type Broker, type Fill, type Side } from "./engine.ts";

/**
 * Real orders on Gemini Prediction Markets.
 * Docs: https://developer.gemini.com/prediction-markets-spec/trading
 *
 * Every order is an immediate-or-cancel limit: it trades at once at the limit or better, and whatever
 * can't is cancelled. Nothing is ever left resting on Gemini, so if TapLine stops there is no
 * forgotten order that could still fill.
 *
 * An order is sent exactly once. If the reply is lost, the order history is searched for it instead
 * of sending again.
 */

/** Signs a private request. Gemini reads the payload from a header; the body stays empty. */
export interface Auth {
  headers(path: string, fields: Record<string, unknown>): Promise<Record<string, string>>;
}

const encode = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");

export class ApiKeyAuth implements Auth {
  private lastNonce = 0;
  constructor(private key: string, private secret: string) {}

  async headers(path: string, fields: Record<string, unknown>) {
    this.lastNonce = Math.max(Date.now(), this.lastNonce + 1); // must rise on every call
    const payload = encode({ request: path, nonce: String(this.lastNonce), ...fields });
    return {
      "X-GEMINI-APIKEY": this.key,
      "X-GEMINI-PAYLOAD": payload,
      "X-GEMINI-SIGNATURE": createHmac("sha384", this.secret).update(payload).digest("hex"),
    };
  }
}

export class BearerAuth implements Auth {
  constructor(private token: () => Promise<string>) {}

  async headers(path: string, fields: Record<string, unknown>) {
    return { Authorization: `Bearer ${await this.token()}`, "X-GEMINI-PAYLOAD": encode({ request: path, ...fields }) };
  }
}

/** Gemini answered with an error. */
export class GeminiError extends Error {
  constructor(readonly status: number, readonly reason: string, message: string) {
    super(message);
  }
  /** 4xx: Gemini refused, so nothing happened. 5xx: it may have. */
  get refused() {
    return this.status >= 400 && this.status < 500;
  }
}

export class GeminiClient {
  constructor(private base: string, private auth: Auth, private fetchFn: typeof fetch = fetch, private timeoutMs = 8000) {}

  async call<T>(path: string, fields: Record<string, unknown> = {}, method: "GET" | "POST" = "POST"): Promise<T> {
    const res = await this.fetchFn(this.base + path, {
      method,
      headers: { ...(await this.auth.headers(path, fields)), "Cache-Control": "no-cache" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = (await res.json().catch(() => ({}))) as { reason?: string; error?: string; message?: string };
    if (!res.ok) throw new GeminiError(res.status, body.reason ?? body.error ?? "", body.message ?? `Gemini returned HTTP ${res.status}`);
    return body as T;
  }

  /** US dollars available to trade with. */
  async balance(): Promise<number> {
    const rows = await this.call<{ currency: string; available: string }[]>("/v1/balances");
    return Number(rows.find((r) => r.currency === "USD")?.available ?? 0);
  }

  /** Accepting terms is the account holder's to do, on Gemini. TapLine only checks. */
  async acceptedTerms(): Promise<boolean> {
    return (await this.call<{ hasAcceptedLatest: boolean }>("/v1/prediction-markets/terms/status", {}, "GET")).hasAcceptedLatest;
  }
}

interface GeminiOrder {
  orderId: number;
  symbol: string;
  side: "buy" | "sell";
  outcome: Side;
  quantity: string;
  filledQuantity: string;
  price: string;
  avgExecutionPrice: string | null;
}

/** What the user sees when Gemini says no. Anything else falls back to Gemini's own message. */
const REASONS: Record<string, string> = {
  InsufficientFunds: "not enough money in your Gemini account",
  RateLimit: "Gemini is asking us to slow down, try again in a moment",
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class GeminiBroker implements Broker {
  constructor(
    readonly mode: Exclude<AccountMode, "paper">,
    private client: GeminiClient,
    /** How often to look for an order whose reply was lost, and how long to wait before each look. */
    private lookups = 4,
    private lookupDelayMs = 700,
  ) {}

  async buy(symbol: string, side: Side, quantity: number, limit: number): Promise<Fill> {
    const fill = await this.order("buy", symbol, side, quantity, limit);
    if (!fill.quantity) throw new TapError("price moved, tap again");
    return fill;
  }

  async sell(symbol: string, side: Side, quantity: number, limit: number): Promise<Fill> {
    // Gemini has no price of zero; one cent is "whatever anyone will pay".
    const fill = await this.order("sell", symbol, side, quantity, Math.max(limit, 0.01));
    if (!fill.quantity) throw new TapError("no buyers right now");
    return fill;
  }

  async held(symbol: string, side: Side): Promise<number> {
    const { positions } = await this.client.call<{ positions: { symbol: string; outcome: Side; totalQuantity: string }[] }>("/v1/prediction-markets/positions");
    return positions.filter((p) => p.symbol === symbol && p.outcome === side).reduce((s, p) => s + Number(p.totalQuantity), 0);
  }

  private async order(side: "buy" | "sell", symbol: string, outcome: Side, quantity: number, limit: number): Promise<Fill> {
    const order = {
      symbol, side, outcome, orderType: "limit", timeInForce: "immediate-or-cancel",
      quantity: quantity.toFixed(2), price: limit.toFixed(2),
    };
    const sentAt = Date.now();
    try {
      return toFill(this.remember(await this.client.call<GeminiOrder>("/v1/prediction-markets/order", order)));
    } catch (err) {
      if (err instanceof GeminiError && err.refused) throw new TapError(REASONS[err.reason] ?? err.message);
      const found = await this.find(order, sentAt);
      if (found) return toFill(found);
      throw new UnknownFillError(`no word from Gemini about ${side} ${order.quantity} ${symbol}`);
    }
  }

  /** The reply never came: look for the order itself. Null means it couldn't be found, not that it isn't there. */
  private async find(order: { symbol: string; side: string; outcome: Side; quantity: string; price: string }, sentAt: number) {
    for (let i = 0; i < this.lookups; i++) {
      await wait(this.lookupDelayMs);
      try {
        const { orders } = await this.client.call<{ orders: GeminiOrder[] }>("/v1/prediction-markets/orders/history", {
          symbol: order.symbol,
          from: sentAt - 5000, // clocks differ a little
        });
        // Orders are sent one at a time per account, so the newest exact match is ours.
        const mine = orders
          .filter((o) => o.side === order.side && o.outcome === order.outcome && Number(o.quantity) === Number(order.quantity) && Number(o.price) === Number(order.price))
          .sort((a, b) => b.orderId - a.orderId)[0];
        if (mine && !this.seen.has(mine.orderId)) return this.remember(mine);
      } catch {
        // keep looking
      }
    }
    return null;
  }

  /** Orders already accounted for, so an identical earlier one is never mistaken for a lost one. */
  private seen = new Set<number>();
  private remember(o: GeminiOrder) {
    this.seen.add(o.orderId);
    return o;
  }
}

const toFill = (o: GeminiOrder): Fill => ({
  quantity: Number(o.filledQuantity),
  price: Number(o.avgExecutionPrice ?? o.price),
});
