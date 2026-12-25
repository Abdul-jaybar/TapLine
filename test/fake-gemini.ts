import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export const KEY = "account-test", SECRET = "not-a-real-secret";

export interface FakeOrder {
  orderId: number; symbol: string; side: string; outcome: string; quantity: string; filledQuantity: string;
  price: string; avgExecutionPrice: string | null; at: number;
}

/**
 * A stand-in for Gemini's private API that checks signatures the way Gemini documents them.
 * `next` scripts how the coming orders behave; by default they fill completely at their limit.
 */
export async function fakeGemini() {
  const state = {
    usd: 500,
    acceptedTerms: true,
    /** Bearer tokens that work, as an alternative to the API key. */
    bearers: new Set<string>(),
    orders: [] as FakeOrder[],
    requests: [] as { path: string; payload: Record<string, unknown> }[],
    positions: [] as { symbol: string; outcome: string; totalQuantity: string }[],
    next: [] as { fill?: number; price?: number; reject?: { status: number; reason: string }; loseReply?: boolean; loseOrder?: boolean }[],
    tokenCalls: [] as Record<string, string>[],
    refreshWorks: true,
  };
  let nextId = 1000, lastNonce = 0, tokenN = 0;

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const path = req.url!;
    let body = "";
    for await (const chunk of req) body += chunk;

    if (path === "/auth/token") {
      const fields = JSON.parse(body) as Record<string, string>;
      state.tokenCalls.push(fields);
      if (fields.grant_type === "refresh_token" && !state.refreshWorks) return json(res, 400, { error: "invalid_grant" });
      const access = `access-${++tokenN}`;
      state.bearers.add(access);
      return json(res, 200, { access_token: access, refresh_token: `refresh-${tokenN}`, token_type: "bearer", expires_in: 86399 });
    }
    if (path === "/auth/token/revoke") return json(res, 200, {});

    const raw = req.headers["x-gemini-payload"] as string;
    const payload = JSON.parse(Buffer.from(raw, "base64").toString()) as Record<string, unknown>;
    const bearer = req.headers.authorization?.replace("Bearer ", "");
    if (bearer) {
      if (!state.bearers.has(bearer)) return json(res, 401, { result: "error", reason: "InvalidToken", message: "bad token" });
    } else {
      const want = createHmac("sha384", SECRET).update(raw).digest("hex");
      if (req.headers["x-gemini-apikey"] !== KEY || req.headers["x-gemini-signature"] !== want) return json(res, 401, { result: "error", reason: "InvalidSignature", message: "bad signature" });
      if (Number(payload.nonce) <= lastNonce) return json(res, 400, { result: "error", reason: "InvalidNonce", message: "nonce must increase" });
      lastNonce = Number(payload.nonce);
    }
    if (payload.request !== path || body) return json(res, 400, { result: "error", reason: "EndpointMismatch", message: "bad request" });
    state.requests.push({ path, payload });

    if (path === "/v1/balances") return json(res, 200, [{ currency: "BTC", available: "1" }, { currency: "USD", available: String(state.usd) }]);
    if (path === "/v1/prediction-markets/terms/status") return json(res, 200, { hasAcceptedLatest: state.acceptedTerms });
    if (path === "/v1/prediction-markets/positions") return json(res, 200, { positions: state.positions, total: state.positions.length });
    if (path === "/v1/prediction-markets/orders/history") {
      return json(res, 200, { orders: state.orders.filter((o) => o.symbol === payload.symbol && o.at >= Number(payload.from)) });
    }
    if (path === "/v1/prediction-markets/order") {
      const how = state.next.shift() ?? {};
      if (how.reject) return json(res, how.reject.status, { result: "error", reason: how.reject.reason, message: `Gemini says ${how.reject.reason}` });
      const quantity = Number(payload.quantity), filled = Math.min(quantity, how.fill ?? quantity);
      const order: FakeOrder = {
        orderId: ++nextId, symbol: String(payload.symbol), side: String(payload.side), outcome: String(payload.outcome),
        quantity: String(payload.quantity), filledQuantity: filled.toFixed(2), price: String(payload.price),
        avgExecutionPrice: filled ? String(how.price ?? payload.price) : null, at: Date.now(),
      };
      if (!how.loseOrder) state.orders.push(order);
      if (how.loseReply || how.loseOrder) return void req.socket.destroy();
      return json(res, 201, order);
    }
    json(res, 404, { result: "error", reason: "NotFound", message: path });
  }

  const server = createServer((req, res) => void handle(req, res).catch((err) => json(res, 500, { message: String(err) })));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const sent = () => state.requests.filter((r) => r.path === "/v1/prediction-markets/order").map((r) => r.payload);
  return { url, state, sent, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}
