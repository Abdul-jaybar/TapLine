import { createHash, randomBytes } from "node:crypto";
import type { OAuthSettings } from "./config.ts";

/**
 * "Sign in with Gemini": OAuth 2.0 authorization code flow.
 * Docs: https://developer.gemini.com/authentication/oauth
 *
 * Tokens stay in this process's memory. They are never written to disk or sent to the browser,
 * which only holds a random cookie. After a restart people sign in again.
 */
export const SCOPES = ["balances:read", "orders:read", "orders:create", "positions:read"];

const token = (bytes = 32) => randomBytes(bytes).toString("base64url");
const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

interface Tokens {
  access: string;
  refresh: string;
  expiresAt: number;
}

interface PendingLogin {
  cookie: string;
  verifier: string;
  expiresAt: number;
}

const LOGIN_TTL_MS = 10 * 60_000;

export class GeminiOAuth {
  private pending = new Map<string, PendingLogin>();
  private tokens = new Map<string, Tokens>();
  private refreshing = new Map<string, Promise<string>>();

  constructor(private settings: OAuthSettings, private fetchFn: typeof fetch = fetch, private now: () => number = Date.now) {}

  static newCookie = () => token(24);

  signedIn(cookie: string | undefined): cookie is string {
    return !!cookie && this.tokens.has(cookie);
  }

  /** Where to send the browser to sign in. `cookie` ties the answer to the browser that asked. */
  begin(cookie: string): string {
    for (const [k, p] of this.pending) if (p.expiresAt < this.now()) this.pending.delete(k);
    const state = token(), verifier = token(48);
    this.pending.set(state, { cookie, verifier, expiresAt: this.now() + LOGIN_TTL_MS });
    const url = new URL("/auth", this.settings.exchange);
    const q = url.searchParams;
    q.set("client_id", this.settings.clientId);
    q.set("response_type", "code");
    q.set("redirect_uri", this.settings.redirectUri);
    q.set("scope", SCOPES.join(","));
    q.set("state", state);
    if (!this.settings.clientSecret) {
      q.set("code_challenge", challengeOf(verifier));
      q.set("code_challenge_method", "S256");
    }
    return url.toString();
  }

  /** Gemini sent the browser back. Each state works once, and only in the browser that started it. */
  async finish(cookie: string | undefined, state: string | undefined, code: string | undefined): Promise<void> {
    const login = state ? this.pending.get(state) : undefined;
    if (state) this.pending.delete(state);
    if (!login || !code || !cookie || login.cookie !== cookie || login.expiresAt < this.now()) {
      throw new Error("That sign-in link has expired. Please try again.");
    }
    await this.exchange(cookie, {
      grant_type: "authorization_code",
      code,
      redirect_uri: this.settings.redirectUri,
      ...(this.settings.clientSecret ? {} : { code_verifier: login.verifier }),
    });
  }

  /** A token that is good for at least another minute. */
  async accessToken(cookie: string): Promise<string> {
    const t = this.tokens.get(cookie);
    if (!t) throw new Error("Not signed in to Gemini");
    if (t.expiresAt - this.now() > 60_000) return t.access;
    // Refresh tokens are single use, so two requests must never spend the same one.
    let p = this.refreshing.get(cookie);
    if (!p) {
      p = this.exchange(cookie, { grant_type: "refresh_token", refresh_token: t.refresh }).finally(() => this.refreshing.delete(cookie));
      this.refreshing.set(cookie, p);
    }
    return p;
  }

  async signOut(cookie: string): Promise<void> {
    const t = this.tokens.get(cookie);
    this.tokens.delete(cookie);
    if (t) await this.post("/auth/token/revoke", { token: t.refresh }).catch(() => {}); // forgotten here either way
  }

  private async exchange(cookie: string, fields: Record<string, string>): Promise<string> {
    const res = await this.post("/auth/token", fields);
    if (!res.ok) {
      if (res.status < 500) this.tokens.delete(cookie); // revoked or expired: signing in again is the only way back
      throw new Error("Gemini didn't accept the sign-in. Please try again.");
    }
    const b = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number };
    if (!b.access_token || !b.refresh_token) throw new Error("Gemini's sign-in answer was incomplete. Please try again.");
    this.tokens.set(cookie, { access: b.access_token, refresh: b.refresh_token, expiresAt: this.now() + (b.expires_in ?? 0) * 1000 });
    return b.access_token;
  }

  private post(path: string, fields: Record<string, string>) {
    const { clientId, clientSecret, exchange } = this.settings;
    return this.fetchFn(exchange + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), ...fields }),
      signal: AbortSignal.timeout(10_000),
    });
  }
}
