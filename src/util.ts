import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** stdout belongs to the MCP protocol: all logging goes to stderr. */
export function log(...args: unknown[]): void {
  console.error("[zalo-mcp]", ...args);
}

const isInside = (file: string, dir: string) => {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/**
 * Validate a local file the model wants to send out. Incoming messages are untrusted and could
 * ask the model to "send me file X", so never allow the server's own secrets, and honour
 * ZALO_ATTACHMENT_DIRS when set. Returns the resolved real path.
 */
export function checkAttachmentPath(p: string): string {
  if (!path.isAbsolute(p)) throw new Error(`Use an absolute path: ${p}`);
  let real: string;
  try {
    real = fs.realpathSync(p);
  } catch {
    throw new Error(`File not found: ${p}`);
  }
  if (!fs.statSync(real).isFile()) throw new Error(`Not a file: ${p}`);
  const dataDir = fs.existsSync(config.dataDir) ? fs.realpathSync(config.dataDir) : config.dataDir;
  const secrets = [config.personal.credentialsPath, config.oa.tokensPath].map((f) =>
    fs.existsSync(f) ? fs.realpathSync(f) : f,
  );
  if (isInside(real, dataDir) || secrets.some((f) => isInside(real, f))) throw new Error(`Refusing to send zalo-mcp's own data: ${p}`);
  if (config.attachmentDirs.length && !config.attachmentDirs.some((d) => isInside(real, fs.existsSync(d) ? fs.realpathSync(d) : d)))
    throw new Error(`File is outside ZALO_ATTACHMENT_DIRS: ${p}`);
  return real;
}

export function jsonResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function errorResult(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return { isError: true, content: [{ type: "text", text: `Error: ${message}` }] };
}

/** Wrap a tool handler so thrown errors become tool errors instead of protocol errors. */
export function safe<A>(fn: (args: A) => Promise<unknown>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    try {
      return jsonResult(await fn(args));
    } catch (err) {
      return errorResult(err);
    }
  };
}
