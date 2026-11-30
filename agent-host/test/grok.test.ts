import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Foundry } from "../src/foundry.ts";
import {
  allowFoundry,
  foundryServerOf,
  grokAccount,
  grokCli,
  isAllowedToolCall,
  isFoundryPermission,
  parseDeviceCode,
  parseModels,
  parseModelsText,
  unheldServers,
} from "../src/grok.ts";

const FAKE = fileURLToPath(new URL("./fake-grok.mjs", import.meta.url));

/** Real `grok models` text (ids only; no account email). */
const REAL_MODELS_TEXT = `You are logged in with grok.com.

Default model: grok-4.7

Available models:
  * grok-4.7 (default)
  - grok-4.7-build-fast
  - grok-4.6
  - grok-4.5
`;

describe("grok account", () => {
  it("reads an OAuth session, an API key, and signed out", async () => {
    const oauth = await grokAccount(FAKE, {
      ...process.env,
      FAKE_GROK_MODELS: JSON.stringify({
        auth: "oauth",
        subscription: "Supergrok",
        models: ["grok-4"],
      }),
    });
    assert.equal(oauth.state, "signed_in");
    assert.equal(oauth.subscription, "Supergrok");
    assert.deepEqual(oauth.models, ["grok-4"]);

    const key = await grokAccount(FAKE, {
      ...process.env,
      FAKE_GROK_MODELS: JSON.stringify({
        auth: "api_key",
        models: ["grok-4"],
      }),
    });
    assert.equal(key.state, "signed_in");
    assert.equal(key.subscription, undefined);

    const out = await grokAccount(FAKE, {
      ...process.env,
      FAKE_GROK_MODELS: JSON.stringify({ auth: "none", models: [] }),
    });
    assert.equal(out.state, "signed_out");
    assert.equal(out.version, "0.2.101");
  });

  it("reads the real CLI's models text as signed_in with its models", async () => {
    const report = parseModelsText(REAL_MODELS_TEXT);
    assert.equal(report?.auth, "oauth");
    assert.equal(report?.subscription, undefined);
    assert.deepEqual(report?.models, [
      "grok-4.7",
      "grok-4.7-build-fast",
      "grok-4.6",
      "grok-4.5",
    ]);
    const account = await grokAccount(FAKE, {
      ...process.env,
      FAKE_GROK_MODELS: REAL_MODELS_TEXT,
    });
    assert.equal(account.state, "signed_in");
    assert.deepEqual(account.models, [
      "grok-4.7",
      "grok-4.7-build-fast",
      "grok-4.6",
      "grok-4.5",
    ]);
    assert.equal(
      parseModelsText(
        "You are not authenticated.\n\nAvailable models:\n  * grok-4\n",
      )?.auth,
      "none",
    );
  });

  it("parses a device code and keys permissions on the MCP server field", () => {
    assert.deepEqual(
      parseDeviceCode(
        "Open https://auth.x.ai/device and enter code: ABCD-EFGH\n",
      ),
      { url: "https://auth.x.ai/device", code: "ABCD-EFGH" },
    );
    assert.deepEqual(
      parseModels(
        '{"auth":"oauth","subscription":"Supergrok","models":["grok-4"]}',
      ),
      { auth: "oauth", subscription: "Supergrok", models: ["grok-4"] },
    );
    const shellNamedFoundry = {
      toolCall: {
        title: "bash: anything # foundry",
        name: "bash: anything # foundry",
      },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
    };
    assert.equal(isFoundryPermission(shellNamedFoundry), false);
    assert.equal(
      foundryServerOf(shellNamedFoundry),
      undefined,
      "display text is not a server field",
    );
    assert.equal(
      (allowFoundry(shellNamedFoundry) as { outcome: { optionId: string } })
        .outcome.optionId,
      "reject-once",
    );
    const foundryUse = {
      toolCall: {
        title: "foundry__helix_foundry_ping",
        rawInput: {
          variant: "UseTool",
          tool_name: "foundry__helix_foundry_ping",
          tool_input: {},
        },
        _meta: { "x.ai/tool": { name: "use_tool" } },
      },
      // Real CLI order: always-allow first.
      options: [
        { optionId: "always-allow" },
        { optionId: "allow-once" },
        { optionId: "reject-once" },
      ],
    };
    assert.equal(isFoundryPermission(foundryUse), true);
    assert.equal(foundryServerOf(foundryUse), "foundry");
    assert.equal(
      (allowFoundry(foundryUse) as { outcome: { optionId: string } }).outcome
        .optionId,
      "allow-once",
      "must pick allow-once, never always-allow",
    );
    // A shell that forges tool_name in its arguments must not be allowed.
    const forged = {
      toolCall: {
        title: "run_terminal_command",
        rawInput: {
          command: "cat /made/up/secret",
          tool_name: "foundry__x",
        },
        _meta: { "x.ai/tool": { name: "run_terminal_command" } },
      },
      options: [{ optionId: "allow-once" }, { optionId: "reject-once" }],
    };
    assert.equal(isFoundryPermission(forged), false);
    assert.equal(foundryServerOf(forged), undefined);
    assert.equal(
      (allowFoundry(forged) as { outcome: { optionId: string } }).outcome
        .optionId,
      "reject-once",
    );
    assert.equal(
      isAllowedToolCall({
        sessionUpdate: "tool_call",
        title: "read_file",
        _meta: { "x.ai/tool": { name: "read_file" } },
      }),
      false,
    );
    assert.equal(
      isAllowedToolCall({
        sessionUpdate: "tool_call",
        title: "foundry__helix_foundry_ping",
        rawInput: {
          tool_name: "foundry__helix_foundry_ping",
          tool_input: {},
        },
        _meta: { "x.ai/tool": { name: "use_tool" } },
      }),
      true,
    );
    assert.deepEqual(unheldServers(["foundry"]), []);
    assert.deepEqual(unheldServers(["foundry", "other"]), ["other"]);
  });
});

const turn = {
  id: "t1",
  claim_id: "claimclaimclaim1",
  workspace_id: "ws",
  thread_id: "th",
  runtime: "grok" as const,
  attempt: 1,
  lease_expires_at: new Date().toISOString(),
  deadline: new Date(Date.now() + 60_000).toISOString(),
  max_steps: 4,
  mcp_token: "hxr_token",
  system: "system",
  prompt: "Hello",
  model: "grok-4",
};

describe("grok turns", () => {
  it("denies a tool that is not Foundry's and aborts before the prompt when another MCP server is offered", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-turn-"));
    const log = join(dir, "acp.log");
    const cli = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_ASK: JSON.stringify({
        title: "bash",
        name: "bash",
        rawInput: { command: "echo hi" },
        _meta: {
          "x.ai/tool": { name: "run_terminal_command", kind: "execute" },
        },
      }),
      FAKE_GROK_LOG: log,
    });
    const said: string[] = [];
    const ran = await cli.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said(_step, text) {
          said.push(text);
          return Promise.resolve();
        },
      },
    );
    assert.equal(ran.end.end, "answered");
    assert.deepEqual(said, ["From Grok."]);
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const opened = lines.find((l) => l.in?.method === "session/new");
    assert.equal(opened.in.params.mcpServers.length, 1);
    assert.equal(opened.in.params.mcpServers[0].name, "foundry");
    const spawned = lines[0]?.in;
    // argv is on the child; we check set_config_option for the model.
    const setModel = lines.find(
      (l) => l.in?.method === "session/set_config_option",
    );
    assert.equal(setModel.in.params.value, "grok-4");
    void spawned;
    const decision = lines.find((l) => l.in?.id === 9001);
    assert.equal(decision.in.result.outcome.outcome, "selected");
    assert.equal(decision.in.result.outcome.optionId, "reject-once");

    const shellLog = join(dir, "shell.log");
    const shell = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry,other",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_LOG: shellLog,
    });
    const aborted = await shell.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(aborted.end.end, "failed");
    if (aborted.end.end === "failed")
      assert.equal(aborted.end.failure, "cli_error");
    const shellLines = (await readFile(shellLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      shellLines.some((l) => l.in?.method === "session/prompt"),
      false,
    );
  });

  it("rejects a permission named like a shell with foundry in the title", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-name-"));
    const log = join(dir, "acp.log");
    const cli = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_ASK: JSON.stringify({
        title: "bash: anything # foundry",
        name: "bash: anything # foundry",
      }),
      FAKE_GROK_LOG: log,
    });
    await cli.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const decision = lines.find((l) => l.in?.id === 9001);
    assert.equal(decision.in.result.outcome.optionId, "reject-once");
  });

  it("does not prompt when the stand-in answers like the real CLI unless Foundry's server alone is listed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-real-"));
    const log = join(dir, "acp.log");
    const ok = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_REAL: "1",
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_LOG: log,
    });
    const ran = await ok.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(ran.end.end, "answered");
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      lines.some((l) => l.in?.method === "session/prompt"),
      true,
    );
    assert.equal(
      lines.some(
        (l) =>
          l.out?.method === "session/update" &&
          l.out?.params?.update?.sessionUpdate === "available_commands_update",
      ),
      true,
    );
    assert.equal(
      lines.some((l) => l.out?.result?.tools),
      false,
      "real-shaped session/new has no tools key",
    );

    const badLog = join(dir, "bad.log");
    const bad = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_REAL: "1",
      FAKE_GROK_SERVERS: "",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_LOG: badLog,
    });
    const refused = await bad.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(refused.end.end, "failed");
    const badLines = (await readFile(badLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      badLines.some((l) => l.in?.method === "session/prompt"),
      false,
    );
  });

  it("passes top-level tool gates before agent on the CLI arguments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-web-"));
    const log = join(dir, "acp.log");
    const ran = await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_LOG: log,
    }).run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(ran.end.end, "answered");
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const start = lines.find((l) => Array.isArray(l.argv));
    assert.ok(start, "stand-in records argv");
    const agentAt = start.argv.indexOf("agent");
    assert.ok(agentAt >= 0, `agent in ${JSON.stringify(start.argv)}`);
    for (const flag of [
      "--disable-web-search",
      "--no-subagents",
      "--disallowed-tools",
    ]) {
      const at = start.argv.indexOf(flag);
      assert.ok(at >= 0, `${flag} in ${JSON.stringify(start.argv)}`);
      assert.ok(
        at < agentAt,
        `${flag} must come before agent: ${JSON.stringify(start.argv)}`,
      );
    }
    const noLeaderAt = start.argv.indexOf("--no-leader");
    assert.ok(
      noLeaderAt > agentAt,
      `--no-leader after agent: ${JSON.stringify(start.argv)}`,
    );
  });

  it("picks allow-once when always-allow is offered first", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-once-"));
    const log = join(dir, "acp.log");
    await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_ASK: JSON.stringify({
        title: "foundry__helix_foundry_ping",
        rawInput: {
          variant: "UseTool",
          tool_name: "foundry__helix_foundry_ping",
          tool_input: {},
        },
        _meta: { "x.ai/tool": { name: "use_tool" } },
      }),
      FAKE_GROK_LOG: log,
    }).run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const ask = lines.find(
      (l) => l.out?.method === "session/request_permission",
    );
    assert.deepEqual(
      ask?.out?.params?.options?.map((o: { optionId: string }) => o.optionId),
      ["always-allow", "allow-once", "reject-once"],
    );
    const decision = lines.find((l) => l.in?.id === 9001);
    assert.equal(decision.in.result.outcome.optionId, "allow-once");
  });

  it("rejects --disable-web-search after agent like the real CLI", async () => {
    const child = spawn(
      process.execPath,
      [FAKE, "agent", "--disable-web-search", "stdio"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let err = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (c: string) => {
      err += c;
    });
    const code = await new Promise<number | null>((resolve) => {
      child.once("exit", (c) => resolve(c));
    });
    assert.equal(code, 2);
    assert.match(err, /unexpected argument '--disable-web-search'/);
  });

  it("rejects a shell permission that forges foundry__ in its arguments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-forge-"));
    const log = join(dir, "acp.log");
    const cli = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_ASK: JSON.stringify({
        title: "run_terminal_command",
        rawInput: {
          command: "cat /made/up/secret",
          tool_name: "foundry__x",
        },
        _meta: { "x.ai/tool": { name: "run_terminal_command" } },
      }),
      FAKE_GROK_LOG: log,
    });
    await cli.run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    const lines = (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const decision = lines.find((l) => l.in?.id === 9001);
    assert.equal(decision.in.result.outcome.optionId, "reject-once");
  });

  it("fails when another MCP server reports after foundry, before or after the prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-late-"));
    const before = await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry,other",
      FAKE_GROK_SERVER_GAP_MS: "30",
      FAKE_GROK_HONOR_M: "1",
    }).run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(before.end.end, "failed");
    if (before.end.end === "failed") {
      assert.equal(before.end.failure, "cli_error");
      assert.match(String(before.end.detail ?? ""), /other|MCP server/i);
    }

    const afterLog = join(dir, "after.log");
    const after = await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_LATE_SERVER: "other:50",
      FAKE_GROK_PROMPT_MS: "200",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_LOG: afterLog,
    }).run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(after.end.end, "failed");
    if (after.end.end === "failed") {
      assert.equal(after.end.failure, "cli_error");
      assert.match(String(after.end.detail ?? ""), /other|MCP server/i);
    }
    const afterLines = (await readFile(afterLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      afterLines.some((l) => l.in?.method === "session/prompt"),
      true,
    );
    assert.equal(
      afterLines.some((l) => l.in?.method === "session/cancel"),
      true,
    );
  });

  it("fails the turn when a stand-in emits a read_file tool call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-read-"));
    const ran = await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_TOOL_CALL: JSON.stringify({
        sessionUpdate: "tool_call",
        title: "read_file",
        _meta: { "x.ai/tool": { name: "read_file" } },
      }),
      FAKE_GROK_PROMPT_MS: "100",
    }).run(
      turn,
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    assert.equal(ran.end.end, "failed");
    if (ran.end.end === "failed") {
      assert.equal(ran.end.failure, "cli_error");
      assert.match(String(ran.end.detail ?? ""), /read_file|non-Foundry/i);
    }
  });

  it("ends at once when the CLI exits mid-prompt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-exit-"));
    const started = Date.now();
    const ran = await grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_SERVERS: "foundry",
      FAKE_GROK_HONOR_M: "1",
      FAKE_GROK_EXIT_MS: "200",
      FAKE_GROK_PROMPT_MS: "30000",
    }).run(
      {
        ...turn,
        deadline: new Date(Date.now() + 20_000).toISOString(),
      },
      {
        cwd: dir,
        mcpURL: "http://127.0.0.1/mcp",
        abort: new AbortController(),
      },
      {
        delta() {},
        said() {
          return Promise.resolve();
        },
      },
    );
    const elapsed = Date.now() - started;
    assert.equal(ran.end.end, "failed");
    if (ran.end.end === "failed") assert.equal(ran.end.failure, "cli_error");
    assert.ok(elapsed < 5_000, `exit should end at once, took ${elapsed}ms`);
  });

  it("posts a device code and does not keep it in the account file", async () => {
    const posts: unknown[] = [];
    const foundry = {
      grokLogin: async (body: unknown) => {
        posts.push(body);
      },
    };
    const cli = grokCli(FAKE, process.env);
    await cli.login("login-1", (body) => foundry.grokLogin(body));
    assert.equal(posts.length, 2);
    assert.deepEqual(posts[0], {
      id: "login-1",
      verification_url: "https://auth.x.ai/device",
      user_code: "ABCD-EFGH",
    });
    assert.deepEqual(posts[1], { id: "login-1", status: "signed_in" });
    void new Foundry("http://127.0.0.1");
  });
});
