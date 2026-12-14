// Minimal Volvo Cars API client: OAuth (Volvo ID, PKCE) + REST calls.
// No dependencies; needs Node 22.6+ (native fetch, --experimental-strip-types).

import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// New Volvo ID server. Legacy client IDs start with "dc-" and use the old one.
const NEW_AUTH = {
  authorize: "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect/auth",
  token: "https://auth.volvocars.com/realms/volvocars/protocol/openid-connect/token",
};
const LEGACY_AUTH = {
  authorize: "https://volvoid.eu.volvocars.com/as/authorization.oauth2",
  token: "https://volvoid.eu.volvocars.com/as/token.oauth2",
};

export const API_URL = "https://api.volvocars.com";

// Read-only scopes we need. Your developer-portal app must have these ticked.
export const SCOPES = [
  "openid",
  "conve:battery_charge_level",
  "conve:connectivity_status",
  "conve:diagnostics_engine_status",
  "conve:engine_status",
  "conve:fuel_status",
  "conve:odometer_status",
  "conve:trip_statistics",
  "conve:vehicle_relation",
  "energy:capability:read",
  "energy:state:read",
  "location:read",
];

export type Config = {
  clientId: string;
  clientSecret: string;
  apiKey: string;
  redirectUri: string;
  vin?: string;
  tokenFile: string;
};

export type Tokens = {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch seconds
};

export function loadEnv(path = ".env"): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

export function loadConfig(): Config {
  loadEnv();
  const need = (k: string): string => {
    const v = process.env[k];
    if (!v) throw new Error(`Missing ${k} in .env (see .env.example)`);
    return v;
  };
  return {
    clientId: need("VOLVO_CLIENT_ID"),
    clientSecret: need("VOLVO_CLIENT_SECRET"),
    apiKey: need("VOLVO_API_KEY"),
    redirectUri: need("VOLVO_REDIRECT_URI"),
    vin: process.env.VOLVO_VIN || undefined,
    tokenFile: process.env.VOLVO_TOKEN_FILE || "data/tokens.json",
  };
}

function authServer(cfg: Config) {
  return cfg.clientId.startsWith("dc-") ? LEGACY_AUTH : NEW_AUTH;
}

export function makePkce() {
  const verifier = randomBytes(64).toString("base64url"); // 86 chars
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function authorizeUrl(cfg: Config, challenge: string, state: string): string {
  const u = new URL(authServer(cfg).authorize);
  u.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: SCOPES.join(" "),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  return u.toString();
}

async function tokenRequest(cfg: Config, body: Record<string, string>): Promise<Tokens> {
  const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
  const res = await fetch(authServer(cfg).token, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(body),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Token request failed (${res.status}): ${json.error ?? ""} ${json.error_description ?? ""}`);
  }
  return {
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? body.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + Number(json.expires_in),
  };
}

export function exchangeCode(cfg: Config, code: string, verifier: string) {
  return tokenRequest(cfg, {
    grant_type: "authorization_code",
    code,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier,
  });
}

export function saveTokens(cfg: Config, t: Tokens): void {
  mkdirSync(dirname(cfg.tokenFile), { recursive: true });
  writeFileSync(cfg.tokenFile, JSON.stringify(t, null, 2), { mode: 0o600 });
}

export class VolvoClient {
  private tokens: Tokens;
  private cfg: Config;

  constructor(cfg: Config) {
    this.cfg = cfg;
    if (!existsSync(cfg.tokenFile)) {
      throw new Error(`No ${cfg.tokenFile}. Run "npm run auth" first.`);
    }
    this.tokens = JSON.parse(readFileSync(cfg.tokenFile, "utf8"));
  }

  private async accessToken(): Promise<string> {
    if (this.tokens.expires_at - 60 < Date.now() / 1000) {
      this.tokens = await tokenRequest(this.cfg, {
        grant_type: "refresh_token",
        refresh_token: this.tokens.refresh_token,
      });
      saveTokens(this.cfg, this.tokens);
    }
    return this.tokens.access_token;
  }

  /** GET a path under api.volvocars.com. Returns { status, body }; never throws on HTTP errors. */
  async get(path: string): Promise<{ status: number; body: any }> {
    const res = await fetch(API_URL + path, {
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        "vcc-api-key": this.cfg.apiKey,
        Accept: "application/json",
      },
    });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  }

  async vins(): Promise<string[]> {
    const { status, body } = await this.get("/connected-vehicle/v2/vehicles");
    if (status !== 200) throw new Error(`Listing vehicles failed (${status}): ${JSON.stringify(body)}`);
    return (body.data ?? []).map((v: any) => v.vin);
  }
}
