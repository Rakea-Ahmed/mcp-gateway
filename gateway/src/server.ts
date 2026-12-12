import { randomUUID } from "node:crypto";
import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticate } from "./auth/tokens.js";
import { config } from "./config.js";
import { sessions } from "./session.js";
import { registerTools } from "./tools/index.js";

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));

const transports = new Map<string, StreamableHTTPServerTransport>();

function buildServer(): McpServer {
  const server = new McpServer({ name: "arafat-mcp-gateway", version: "0.1.0" });
  registerTools(server);
  return server;
}

// MCP Streamable HTTP endpoint: POST carries JSON-RPC, GET opens the SSE
// stream, DELETE ends the session. Every request is bearer-authenticated.
app.post("/mcp", authenticate, async (req, res) => {
  const sid = req.headers["mcp-session-id"] as string | undefined;
  const existing = sid ? transports.get(sid) : undefined;
  if (existing) {
    await existing.handleRequest(req, res, req.body);
    return;
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newSid) => {
      transports.set(newSid, transport);
      sessions.set(newSid, { principal: req.principal! });
    },
  });
  transport.onclose = () => {
    const id = transport.sessionId;
    if (id) {
      transports.delete(id);
      sessions.delete(id);
    }
  };
  try {
    const server = buildServer();
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("mcp init failed:", e);
    if (!res.headersSent) res.status(500).json({ error: "mcp init failed" });
  }
});

app.get("/mcp", authenticate, async (req, res) => {
  const transport = transports.get(req.headers["mcp-session-id"] as string);
  if (!transport) {
    res.status(400).json({ error: "unknown session" });
    return;
  }
  await transport.handleRequest(req, res);
});

app.delete("/mcp", authenticate, async (req, res) => {
  const transport = transports.get(req.headers["mcp-session-id"] as string);
  if (!transport) {
    res.status(400).json({ error: "unknown session" });
    return;
  }
  await transport.handleRequest(req, res);
});

app.listen(config.port, () => {
  console.log(`arafat-mcp-gateway listening on :${config.port}`);
});
