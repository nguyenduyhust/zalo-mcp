import crypto from "node:crypto";
import readline from "node:readline/promises";
import { config } from "../config.js";
import { OAUTH_BASE, requestTokens } from "./client.js";

const b64url = (buf: Buffer) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** OAuth v4 (PKCE) login for an Official Account: prints a URL, then reads back the redirect. */
export async function oaLogin(): Promise<void> {
  if (!config.oa.appId || !config.oa.secretKey) {
    throw new Error("Set ZALO_OA_APP_ID and ZALO_OA_SECRET_KEY first (from https://developers.zalo.me → your app).");
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const redirectUri =
    config.oa.redirectUri ||
    (await rl.question("Callback URL registered in your Zalo app (Official Account → Callback URL): ")).trim();

  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(12));
  const url = new URL(`${OAUTH_BASE}/permission`);
  url.search = new URLSearchParams({
    app_id: config.oa.appId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    state,
  }).toString();

  console.log("\n1. Open this URL while logged in as an admin of the OA, and grant access:\n");
  console.log(url.toString());
  console.log("\n2. You will be redirected to your callback URL. Paste the full redirected URL (or just the code).\n");
  const answer = (await rl.question("Redirected URL or code: ")).trim();
  rl.close();

  let code = answer;
  if (answer.startsWith("http")) {
    const params = new URL(answer).searchParams;
    if (params.get("state") && params.get("state") !== state) throw new Error("State mismatch: start the login again.");
    code = params.get("code") ?? "";
  }
  if (!code) throw new Error("No authorization code found.");

  await requestTokens({ code, grant_type: "authorization_code", code_verifier: verifier });
  console.log(`\nTokens saved to ${config.oa.tokensPath}. The access token is refreshed automatically.`);
}
