import type { AccountMode } from "./engine.ts";

/**
 * Where orders go. Paper unless the environment says otherwise:
 *
 *   TAPLINE_ORDERS=paper    (default) pretend money, no account needed
 *   TAPLINE_ORDERS=sandbox  real orders on Gemini's sandbox, with test funds
 *   TAPLINE_ORDERS=live     real money; also needs TAPLINE_LIVE_CONFIRMATION
 *
 * Sandbox and live need one way in: an API key of your own (the server then only listens on this
 * computer, because everyone who reaches it trades your account), or an OAuth app, where each
 * visitor signs in to their own Gemini account.
 */
export const LIVE_PHRASE = "I_ACCEPT_REAL_LOSSES";

export interface OAuthSettings {
  clientId: string;
  /** Set for a confidential client. Without it the app is a public client and uses PKCE. */
  clientSecret?: string;
  redirectUri: string;
  /** e.g. https://exchange.gemini.com */
  exchange: string;
}

export interface Config {
  orders: AccountMode;
  rest: string;
  ws: string;
  port: number;
  /** undefined listens on every interface. */
  host?: string;
  apiKey?: { key: string; secret: string };
  oauth?: OAuthSettings;
  dataDir: string;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const orders = (env.TAPLINE_ORDERS || "paper") as AccountMode;
  if (!["paper", "sandbox", "live"].includes(orders)) throw new Error(`TAPLINE_ORDERS must be paper, sandbox or live, not "${orders}"`);
  const sandbox = orders === "sandbox";
  const port = Number(env.PORT ?? 8787);
  const config: Config = {
    orders,
    port,
    host: env.HOST || undefined,
    rest: env.GEMINI_BASE_URL ?? (sandbox ? "https://api.sandbox.gemini.com" : "https://api.gemini.com"),
    ws: env.GEMINI_WS_URL ?? (sandbox ? "wss://ws.sandbox.gemini.com" : "wss://ws.gemini.com"),
    dataDir: env.TAPLINE_DATA_DIR ?? ".data",
  };
  if (orders === "paper") return config;

  if (orders === "live" && env.TAPLINE_LIVE_CONFIRMATION !== LIVE_PHRASE) {
    throw new Error(`Live orders spend real money. Set TAPLINE_LIVE_CONFIRMATION=${LIVE_PHRASE} if that is what you want.`);
  }
  const key = env.GEMINI_API_KEY, secret = env.GEMINI_API_SECRET, clientId = env.GEMINI_CLIENT_ID;
  if (key && clientId) throw new Error("Set either GEMINI_API_KEY or GEMINI_CLIENT_ID, not both");
  if (key) {
    if (!secret) throw new Error("GEMINI_API_KEY needs GEMINI_API_SECRET");
    if (config.host && !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
      throw new Error("With GEMINI_API_KEY the server must stay on this computer: anyone who can open it trades your account. Remove HOST, or use an OAuth app.");
    }
    return { ...config, host: "127.0.0.1", apiKey: { key, secret } };
  }
  if (clientId) {
    const redirectUri = env.GEMINI_REDIRECT_URI ?? `http://localhost:${port}/auth/callback`;
    return {
      ...config,
      oauth: {
        clientId,
        clientSecret: env.GEMINI_CLIENT_SECRET || undefined,
        redirectUri,
        exchange: env.GEMINI_EXCHANGE_URL ?? (sandbox ? "https://exchange.sandbox.gemini.com" : "https://exchange.gemini.com"),
      },
    };
  }
  throw new Error(`TAPLINE_ORDERS=${orders} needs GEMINI_API_KEY and GEMINI_API_SECRET, or GEMINI_CLIENT_ID. See .env.example.`);
}
