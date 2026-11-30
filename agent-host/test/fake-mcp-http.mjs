#!/usr/bin/env node
// Minimal streamable-HTTP MCP stand-in for real-CLI probes. Two made-up
// tools; no workspace data. Speaks JSON-RPC over POST /mcp.

import { createServer } from "node:http";
import process from "node:process";

const tools = [
  {
    name: "helix_foundry_list_ontologies",
    description: "List made-up ontologies",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "helix_foundry_ping",
    description: "Ping the made-up Foundry server",
    inputSchema: { type: "object", properties: {} },
  },
];

const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
const handle = (msg) => {
  if (!msg || typeof msg !== "object") return null;
  if (msg.method === "initialize") {
    return reply(msg.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-foundry-mcp", version: "0" },
    });
  }
  if (
    msg.method === "notifications/initialized" ||
    msg.method === "initialized"
  )
    return null;
  if (msg.method === "ping") return reply(msg.id, {});
  if (msg.method === "tools/list") return reply(msg.id, { tools });
  if (msg.method === "tools/call") {
    const name = msg.params?.name ?? "";
    const text =
      name === "helix_foundry_list_ontologies"
        ? JSON.stringify({ ontologies: ["Alpha", "Beta"] })
        : `pong:${name}`;
    return reply(msg.id, {
      content: [{ type: "text", text }],
      isError: false,
    });
  }
  if (msg.id !== undefined)
    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  return null;
};

const server = createServer(async (req, res) => {
  if (req.method === "GET") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(": ok\n\n");
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405).end();
    return;
  }
  let text = "";
  for await (const chunk of req) text += chunk;
  let body;
  try {
    body = text ? JSON.parse(text) : undefined;
  } catch {
    res.writeHead(400).end("bad json");
    return;
  }
  const messages = Array.isArray(body) ? body : [body];
  const out = [];
  for (const msg of messages) {
    const r = handle(msg);
    if (r) out.push(r);
  }
  res.writeHead(200, {
    "content-type": "application/json",
    "mcp-session-id": "fake-session",
  });
  if (out.length === 1) res.end(JSON.stringify(out[0]));
  else if (out.length > 1) res.end(JSON.stringify(out));
  else res.end("");
});

const port = Number(process.env.PORT || 0);
server.listen(port, "127.0.0.1", () => {
  const a = server.address();
  const p = typeof a === "object" && a ? a.port : 0;
  process.stdout.write(`http://127.0.0.1:${p}/mcp\n`);
});
