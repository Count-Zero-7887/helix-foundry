#!/usr/bin/env node
// A stand-in for the Grok CLI: --version, models, login --device-auth, and
// `agent stdio` speaking a minimal ACP session shaped like the real CLI.
// FAKE_GROK_ASK sets a permission's toolCall (JSON or a bare name).
// FAKE_GROK_MODELS is models stdout (JSON or text). FAKE_GROK_SERVERS is a
// comma-separated MCP server list announced after session/new (default
// foundry). FAKE_GROK_CURRENT_MODEL is models.currentModelId after session/new
// (default ignores -m unless FAKE_GROK_HONOR_M=1). FAKE_GROK_PROMPT_MS delays
// the prompt answer. FAKE_GROK_LOG receives one JSON line per ACP message.
// FAKE_GROK_REAL=1 answers like the real CLI: text models, no tools key,
// available_commands_update only.

import { appendFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers";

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
  if (process.env.FAKE_GROK_MODELS) {
    process.stdout.write(process.env.FAKE_GROK_MODELS);
    if (!process.env.FAKE_GROK_MODELS.endsWith("\n"))
      process.stdout.write("\n");
  } else if (process.env.FAKE_GROK_REAL === "1") {
    process.stdout.write(
      "You are logged in with grok.com.\n\nDefault model: grok-4\n\nAvailable models:\n  * grok-4 (default)\n  - grok-4-fast\n",
    );
  } else {
    process.stdout.write(
      JSON.stringify({
        auth: "oauth",
        subscription: "Supergrok",
        version: process.env.FAKE_GROK_VERSION || "0.2.101",
        models: ["grok-4", "grok-4-fast"],
      }) + "\n",
    );
  }
  process.exit(0);
}
if (args[0] === "login") {
  process.stderr.write(
    "Open https://auth.x.ai/device and enter code: ABCD-EFGH\n",
  );
  process.exit(process.env.FAKE_GROK_LOGIN === "fail" ? 1 : 0);
}

const mIdx = args.indexOf("-m");
const argvModel = mIdx >= 0 ? args[mIdx + 1] : undefined;
const honorM = process.env.FAKE_GROK_HONOR_M === "1";
const real = process.env.FAKE_GROK_REAL === "1";
const servers = (
  process.env.FAKE_GROK_SERVERS !== undefined
    ? process.env.FAKE_GROK_SERVERS
    : "foundry"
)
  .split(",")
  .filter(Boolean);
const askRaw = process.env.FAKE_GROK_ASK;
const promptMs = Number(process.env.FAKE_GROK_PROMPT_MS || 0);

const send = (msg) => {
  log({ out: msg });
  process.stdout.write(JSON.stringify(msg) + "\n");
};

let promptId;
let sessionModel =
  process.env.FAKE_GROK_CURRENT_MODEL ||
  (honorM && argvModel ? argvModel : "grok-4");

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
        _meta: {
          modelState: {
            currentModelId: honorM && argvModel ? argvModel : sessionModel,
          },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new" || msg.method === "session/load") {
    const result = {
      sessionId: "s-grok",
      models: {
        currentModelId: sessionModel,
        availableModels: [
          { modelId: "grok-4" },
          { modelId: "grok-4-fast" },
          { modelId: "grok-4.6" },
        ],
      },
      configOptions: [
        {
          id: "model",
          currentValue: sessionModel,
          options: [
            { value: "grok-4" },
            { value: "grok-4-fast" },
            { value: "grok-4.6" },
          ],
        },
      ],
    };
    if (!real) {
      // Legacy tests sometimes set FAKE_GROK_TOOLS; ignored for the gate.
    }
    send({ jsonrpc: "2.0", id: msg.id, result });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact" },
            { name: "always-approve" },
            { name: "write-skill-demo" },
          ],
        },
      },
    });
    for (const name of servers) {
      send({
        jsonrpc: "2.0",
        method: "_x.ai/mcp/server_status",
        params: {
          sessionId: "s-grok",
          name,
          source: "local",
          status: "ready",
          reason: "initialized",
        },
      });
    }
    return;
  }
  if (msg.method === "session/set_config_option") {
    if (
      msg.params?.configId === "model" &&
      typeof msg.params.value === "string"
    )
      sessionModel = msg.params.value;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        update: {
          sessionUpdate: "model_changed",
          model_id: sessionModel,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [{ id: "model", currentValue: sessionModel }],
      },
    });
    return;
  }
  if (msg.method === "session/cancel") {
    if (promptId !== undefined) {
      send({
        jsonrpc: "2.0",
        id: promptId,
        result: { stopReason: "cancelled" },
      });
      promptId = undefined;
    }
    return;
  }
  if (msg.method === "session/prompt") {
    promptId = msg.id;
    const finish = () => {
      if (askRaw) {
        let toolCall;
        try {
          toolCall = JSON.parse(askRaw);
        } catch {
          toolCall = { name: askRaw, title: askRaw };
        }
        send({
          jsonrpc: "2.0",
          id: 9001,
          method: "session/request_permission",
          params: {
            toolCall,
            options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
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
      promptId = undefined;
    };
    if (promptMs > 0) sleep(promptMs, finish);
    else finish();
    return;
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
    promptId = undefined;
  }
});
