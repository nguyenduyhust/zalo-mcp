import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export const DATA_DIR = process.env.ZALO_MCP_DIR || path.join(os.homedir(), ".zalo-mcp");

export const config = {
  dataDir: DATA_DIR,
  /** If set, local files may only be attached from these directories. */
  attachmentDirs: (process.env.ZALO_ATTACHMENT_DIRS || "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((d) => path.resolve(d)),
  /** Disable every tool that sends or changes something. */
  readOnly: envBool("ZALO_READ_ONLY", false),
  personal: {
    credentialsPath: process.env.ZALO_CREDENTIALS_PATH || path.join(DATA_DIR, "credentials.json"),
    /** Keep a websocket listener open to buffer incoming messages. */
    listen: envBool("ZALO_PERSONAL_LISTEN", true),
    /** Buffer size, per conversation. */
    bufferSize: Math.max(1, Number(process.env.ZALO_PERSONAL_BUFFER_SIZE) || 500),
  },
  oa: {
    appId: process.env.ZALO_OA_APP_ID || "",
    secretKey: process.env.ZALO_OA_SECRET_KEY || "",
    accessToken: process.env.ZALO_OA_ACCESS_TOKEN || "",
    refreshToken: process.env.ZALO_OA_REFRESH_TOKEN || "",
    redirectUri: process.env.ZALO_OA_REDIRECT_URI || "",
    tokensPath: process.env.ZALO_OA_TOKENS_PATH || path.join(DATA_DIR, "oa-tokens.json"),
  },
};

export function personalEnabled(): boolean {
  if (process.env.ZALO_PERSONAL_ENABLED !== undefined) return envBool("ZALO_PERSONAL_ENABLED", false);
  return fs.existsSync(config.personal.credentialsPath);
}

export function oaEnabled(): boolean {
  if (process.env.ZALO_OA_ENABLED !== undefined) return envBool("ZALO_OA_ENABLED", false);
  return Boolean(config.oa.accessToken || config.oa.refreshToken || fs.existsSync(config.oa.tokensPath));
}

/** Write a file only the current user can read (it holds session secrets). */
export function writeSecretFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}
