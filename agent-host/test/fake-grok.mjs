#!/usr/bin/env node
// A stand-in for the Grok CLI: --version, models, login --device-auth, and
// `agent stdio` speaking a minimal ACP session. What it offers is
// FAKE_GROK_TOOLS (comma-separated). FAKE_GROK_ASK names a tool it asks
// permission for during the prompt. FAKE_GROK_MODELS is the models JSON.
// FAKE_GROK_LOG, when set, receives one JSON line per ACP message.

import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const log = (msg) => {
  if (process.env.FAKE_GROK_LOG)
    appendFileSync(process.env.FAKE_GROK_LOG, JSON.stringify(msg) + "\n");
};

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(`grok ${process.env.FAKE_GROK_VERSION || "0.2.101"}\n`);
  process.exit(0);
}
if (args[0] === "models") {
  process.stdout.write(
    process.env.FAKE_GROK_MODELS ||
      JSON.stringify({
        auth: "oauth",
        subscription: "Supergrok",
        version: process.env.FAKE_GROK_VERSION || "0.2.101",
        models: ["grok-4", "grok-4-fast"],
      }) + "\n",
  );
  process.exit(0);
}
if (args[0] === "login") {
  process.stderr.write(
    "Open https://auth.x.ai/device and enter code: ABCD-EFGH\n",
  );
  process.exit(process.env.FAKE_GROK_LOGIN === "fail" ? 1 : 0);
}

const tools = (process.env.FAKE_GROK_TOOLS || "foundry")
  .split(",")
  .filter(Boolean)
  .map((name) => ({ name }));
const ask = process.env.FAKE_GROK_ASK;

const send = (msg) => {
  log({ out: msg });
  process.stdout.write(JSON.stringify(msg) + "\n");
};

let promptId;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ in: msg });
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        isAuthenticated: process.env.FAKE_GROK_AUTH !== "0",
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "s-grok", tools },
    });
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    if (ask) {
      send({
        jsonrpc: "2.0",
        id: 9001,
        method: "session/request_permission",
        params: {
          toolCall: { name: ask },
          options: [
            { optionId: "allow_once" },
            { optionId: "reject_once" },
          ],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "From Grok." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
  if (msg.id === 9001) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "From Grok." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: promptId,
      result: { stopReason: "end_turn" },
    });
  }
});
