#!/usr/bin/env node
/**
 * Backwards-compatible stdio MCP entrypoint for Fusion Bridge v2.0.
 * Delegates cleanly to src/mcp/server.mjs.
 */
import { pathToFileURL } from "node:url";
import { createMcpServer, startMcpServer } from "../src/mcp/server.mjs";

export { createMcpServer, startMcpServer };

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  startMcpServer();
}
