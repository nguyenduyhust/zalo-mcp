#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config, oaEnabled, personalEnabled } from "./config.js";
import { oaLogin } from "./oa/login.js";
import { registerOATools } from "./oa/tools.js";
import { personal } from "./personal/client.js";
import { personalLogin } from "./personal/login.js";
import { registerPersonalTools } from "./personal/tools.js";
import { log } from "./util.js";

const HELP = `zalo-mcp: MCP server for Zalo

Usage:
  zalo-mcp            Start the MCP server (stdio)
  zalo-mcp login      Log in a personal Zalo account by QR code
  zalo-mcp oa-login   Authorize a Zalo Official Account (OAuth v4)

Environment: see README.md`;

async function serve() {
  // stdout carries the MCP protocol: make sure no dependency can write stray logs to it.
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);
  const server = new McpServer({ name: "zalo-mcp", version: "0.1.0" });
  const withPersonal = personalEnabled();
  const withOA = oaEnabled();

  if (withPersonal) registerPersonalTools(server);
  if (withOA) registerOATools(server);
  if (!withPersonal && !withOA) {
    log('no account configured: run "zalo-mcp login" (personal) or set ZALO_OA_* (Official Account). See README.');
  }

  await server.connect(new StdioServerTransport());
  log(`ready (personal: ${withPersonal}, oa: ${withOA}, readOnly: ${config.readOnly})`);

  // Log in early so the listener starts buffering incoming messages right away.
  if (withPersonal) personal.api().catch((err) => log("personal login failed:", err?.message ?? err));
}

const cmd = process.argv[2];
const run = cmd === "login" ? personalLogin : cmd === "oa-login" ? oaLogin : cmd ? null : serve;

if (!run) {
  console.log(HELP);
  process.exit(cmd === "help" || cmd === "--help" || cmd === "-h" ? 0 : 1);
} else {
  run().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
