import fs from "node:fs";
import path from "node:path";
import { config, readJsonFile, writeSecretFile } from "../config.js";
import { log } from "../util.js";

const API_BASE = "https://openapi.zalo.me";
export const OAUTH_BASE = "https://oauth.zaloapp.com/v4/oa";

/** -216: access token invalid, -220: access token expired or removed. */
const TOKEN_ERRORS = new Set([-216, -220]);

const ERROR_HINTS: Record<number, string> = {
  [-223]: "the app has not been granted this API for the OA (check the app's OA permissions)",
  [-230]: "the user has not interacted with the OA in the last 7 days, so it cannot message them",
  [-232]: "the user has not interacted with the OA, or the interaction window expired",
  [-32]: "rate limited, try again later",
  [-100]: "an uploaded image attachment expired (they last 7 days), upload it again",
};

export type OATokens = {
  accessToken: string;
  refreshToken: string;
  /** epoch ms */
  expiresAt?: number;
};

type ZaloResponse<T> = { error: number; message: string; data?: T };

export class ZaloOAError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(`Zalo OA error ${code}: ${message}${ERROR_HINTS[code] ? ` (${ERROR_HINTS[code]})` : ""}`);
  }
}

/** Exchange an authorization code or refresh token at the OAuth endpoint. */
export async function requestTokens(params: Record<string, string>): Promise<OATokens> {
  if (!config.oa.appId || !config.oa.secretKey) {
    throw new Error("ZALO_OA_APP_ID and ZALO_OA_SECRET_KEY are required to get or refresh OA tokens.");
  }
  const res = await fetch(`${OAUTH_BASE}/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", secret_key: config.oa.secretKey },
    body: new URLSearchParams({ app_id: config.oa.appId, ...params }),
  });
  const body = (await parseJson(res)) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: string | number;
    expire_in?: string | number;
    error?: number;
    error_name?: string;
    error_description?: string;
  };
  if (!body.access_token || !body.refresh_token) {
    throw new ZaloOAError(body.error ?? res.status, body.error_description || body.error_name || "token request failed");
  }
  const tokens: OATokens = {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: Date.now() + Number(body.expires_in ?? body.expire_in ?? 90000) * 1000,
  };
  // Refresh tokens are single-use: persist the new pair right away.
  writeSecretFile(config.oa.tokensPath, tokens);
  return tokens;
}

async function parseJson(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Zalo returned HTTP ${res.status} with a non-JSON body: ${text.slice(0, 200)}`);
  }
}

class OAClient {
  private tokens: OATokens | null = null;
  private refreshing: Promise<OATokens> | null = null;

  private loadTokens(): OATokens {
    if (this.tokens) return this.tokens;
    const stored = readJsonFile<OATokens>(config.oa.tokensPath);
    // A token file is written on every refresh, so it is newer than the env vars.
    if (stored?.accessToken || stored?.refreshToken) this.tokens = stored;
    else if (config.oa.accessToken || config.oa.refreshToken)
      this.tokens = { accessToken: config.oa.accessToken, refreshToken: config.oa.refreshToken };
    else
      throw new Error(
        'No Zalo OA token. Set ZALO_OA_ACCESS_TOKEN / ZALO_OA_REFRESH_TOKEN, or run "npx zalo-mcp oa-login".',
      );
    return this.tokens;
  }

  private async refresh(): Promise<OATokens> {
    if (!this.refreshing) {
      // Another process (e.g. a second MCP client) may already have used our single-use
      // refresh token and saved the new pair: adopt it instead of failing.
      const stored = readJsonFile<OATokens>(config.oa.tokensPath);
      if (stored?.refreshToken && stored.refreshToken !== this.tokens?.refreshToken) {
        this.tokens = stored;
        const fresh = !stored.expiresAt || Date.now() < stored.expiresAt - 60_000;
        if (fresh && stored.accessToken) return stored;
      }
      const { refreshToken } = this.loadTokens();
      if (!refreshToken) throw new Error("OA access token expired and no refresh token is configured.");
      log("oa: refreshing access token");
      this.refreshing = requestTokens({ refresh_token: refreshToken, grant_type: "refresh_token" })
        .then((t) => (this.tokens = t))
        .finally(() => (this.refreshing = null));
    }
    return this.refreshing;
  }

  private async accessToken(): Promise<string> {
    const t = this.loadTokens();
    const expired = t.expiresAt !== undefined && Date.now() > t.expiresAt - 60_000;
    if (!t.accessToken || expired) return (await this.refresh()).accessToken;
    return t.accessToken;
  }

  private async call<T>(make: (token: string) => Promise<Response>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const res = await make(await this.accessToken());
      const body = (await parseJson(res)) as ZaloResponse<T>;
      if (body.error === 0) return (body.data ?? body) as T;
      if (attempt === 0 && TOKEN_ERRORS.has(body.error) && this.loadTokens().refreshToken) {
        await this.refresh();
        continue;
      }
      throw new ZaloOAError(body.error, body.message);
    }
  }

  get<T>(endpoint: string, data?: Record<string, unknown>): Promise<T> {
    const url = new URL(endpoint, API_BASE);
    if (data) url.searchParams.set("data", JSON.stringify(data));
    return this.call<T>((token) => fetch(url, { headers: { access_token: token } }));
  }

  post<T>(endpoint: string, body: unknown): Promise<T> {
    return this.call<T>((token) =>
      fetch(new URL(endpoint, API_BASE), {
        method: "POST",
        headers: { access_token: token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  async uploadImage(filePath: string): Promise<string> {
    const buf = await fs.promises.readFile(filePath);
    const data = await this.call<{ attachment_id: string }>((token) => {
      const form = new FormData();
      form.append("file", new Blob([buf]), path.basename(filePath));
      return fetch(new URL("/v2.0/oa/upload/image", API_BASE), {
        method: "POST",
        headers: { access_token: token },
        body: form,
      });
    });
    return data.attachment_id;
  }
}

export const oa = new OAClient();
