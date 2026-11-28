import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { Foundry } from "../src/foundry.ts";
import {
  dangerousTool,
  grokAccount,
  grokCli,
  parseDeviceCode,
  parseModels,
  toolNames,
} from "../src/grok.ts";

const FAKE = fileURLToPath(new URL("./fake-grok.mjs", import.meta.url));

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

  it("parses a device code and a model list", () => {
    assert.deepEqual(
      parseDeviceCode(
        "Open https://auth.x.ai/device and enter code: ABCD-EFGH\n",
      ),
      { url: "https://auth.x.ai/device", code: "ABCD-EFGH" },
    );
    assert.deepEqual(
      parseModels('{"auth":"oauth","subscription":"Supergrok","models":["grok-4"]}'),
      { auth: "oauth", subscription: "Supergrok", models: ["grok-4"] },
    );
    assert.equal(dangerousTool("bash"), true);
    assert.equal(dangerousTool("mcp__foundry__search"), false);
    assert.deepEqual(
      toolNames({ tools: [{ name: "foundry" }, { name: "bash" }] }),
      ["foundry", "bash"],
    );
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
  it("denies a tool that is not Foundry's and aborts before the prompt when a shell is offered", async () => {
    const dir = await mkdtemp(join(tmpdir(), "grok-turn-"));
    const log = join(dir, "acp.log");
    const cli = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_TOOLS: "foundry",
      FAKE_GROK_ASK: "bash",
      FAKE_GROK_LOG: log,
    });
    const said: string[] = [];
    const ran = await cli.run(
      turn,
      { cwd: dir, mcpURL: "http://127.0.0.1/mcp", abort: new AbortController() },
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
    const lines = (await readFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    const opened = lines.find((l) => l.in?.method === "session/new");
    assert.equal(opened.in.params.mcpServers.length, 1);
    assert.equal(opened.in.params.mcpServers[0].name, "foundry");
    assert.equal(opened.in.params.model, "grok-4");
    const decision = lines.find((l) => l.in?.id === 9001);
    assert.equal(decision.in.result.outcome.outcome, "selected");
    assert.equal(decision.in.result.outcome.optionId, "reject_once");

    const shellLog = join(dir, "shell.log");
    const shell = grokCli(FAKE, {
      ...process.env,
      FAKE_GROK_TOOLS: "foundry,bash",
      FAKE_GROK_LOG: shellLog,
    });
    const aborted = await shell.run(
      turn,
      { cwd: dir, mcpURL: "http://127.0.0.1/mcp", abort: new AbortController() },
      { delta() {}, said() { return Promise.resolve(); } },
    );
    assert.equal(aborted.end.end, "failed");
    if (aborted.end.end === "failed") assert.equal(aborted.end.failure, "cli_error");
    const shellLines = (await readFile(shellLog, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(
      shellLines.some((l) => l.in?.method === "session/prompt"),
      false,
    );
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
