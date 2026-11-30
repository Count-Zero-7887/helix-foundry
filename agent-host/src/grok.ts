// One turn on the Grok CLI the person signed in to: `grok agent stdio`,
// spoken to over ACP (JSON-RPC on stdin and stdout). The CLI writes
// ~/.grok/auth.json itself; this helper never reads, copies or forwards it.
//
// Each turn, in the thread's empty directory:
//   - a throwaway GROK home (HOME) with an empty config: no owner MCP
//     servers, plugins, skills, hooks or memory. Auth stays at the person's
//     real ~/.grok/auth.json via GROK_AUTH_PATH (the path only; unread);
//   - an agent profile whose tools list is exactly search_tool and use_tool
//     (the real CLI's MCP lookup/call tools). tools: [] does not remove
//     built-ins on the real CLI; a non-empty curated list does. Also
//     --disable-web-search, --no-subagents, --disallowed-tools for common
//     file/shell/web built-ins, and agent --no-leader. The tool_call guard
//     remains the backstop if a built-in is still called. --sandbox is not
//     set: read-only refuses to start on some hosts (docker.sock outside
//     the deny list);
//   - Foundry's MCP server is passed on session/new as foundry; the session's
//     MCP list must settle as exactly foundry before a prompt, and any later
//     `_x.ai/mcp/server_status` for another server cancels the turn;
//   - a permission is allowed only when the CLI's tool is use_tool
//     (`_meta["x.ai/tool"].name`) and its tool_name starts with foundry__,
//     and only as allow-once (never always-allow);
//     a tool_call update that is not that (aside from search_tool, which
//     the real CLI uses to find Foundry's tools) cancels the turn;
//   - the workspace's model via `grok agent -m` and session/set_config_option,
//     checked against models.currentModelId;
//   - session/prompt bounded by the turn's deadline and abort, with tool
//     calls counted against turn.max_steps.
// There is no --always-approve and no yoloMode.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Sessions } from "./config.ts";
import type { Account, End } from "./foundry.ts";
import { promptText, type Cli, type Ran } from "./runtime.ts";

const run = promisify(execFile);

/** The oldest Grok CLI the helper runs: the first that speaks `grok agent stdio`. Foundry holds the same floor (agent.MinGrokVersion). */
export const MIN_GROK = "0.2.101";

/** Foundry's MCP server as the session names it. Foundry's system prompt names it too. */
export const FOUNDRY_MCP = "foundry";

/** The file a thread's directory keeps its Grok session id in. Not ~/.grok. */
const SESSION_FILE = "grok-session";

/** How long the CLI has to start and answer one short request. */
const START_MS = 60_000;

/** How long a device sign-in is allowed to wait for the person. */
const LOGIN_MS = 10 * 60_000;

/** Quiet period with no new MCP server names before the prompt is sent. */
const SETTLE_MS = 250;

const STDERR_KEPT = 4096;

/**
 * Built-in tools the turn also names on --disallowed-tools (belt-and-suspenders).
 * The real gate is the agent profile's tools: [search_tool, use_tool].
 */
const DISALLOWED_BUILTINS = [
  "read_file",
  "run_terminal_cmd",
  "run_terminal_command",
  "list_dir",
  "grep",
  "search_replace",
  "spawn_subagent",
  "task",
  "scheduler_create",
  "workflow",
  "web_search",
  "web_fetch",
].join(",");

/**
 * The agent profile a turn writes. A curated tools list of search_tool and
 * use_tool is what the real CLI honours for removing built-ins; tools: [] is not.
 */
const AGENT_PROFILE = `---
name: foundry-turn
description: Foundry Assistant turn
prompt_mode: full
permission_mode: default
tools:
  - search_tool
  - use_tool
---

You are Foundry's Assistant. Use only Foundry's MCP tools.
`;

/** The throwaway home's config: owner MCP, plugins, skills, hooks and memory off. */
const HOME_CONFIG = `disable_web_search = true

[ui]
permission_mode = "ask"

[plugins]
enabled = []

[skills]
paths = []
server_skill_dirs = []
bundled_skill_dirs = []

[cli]
use_leader = false

[compat.cursor]
mcps = false
skills = false
hooks = false
agents = false
rules = false
sessions = false

[compat.claude]
mcps = false
skills = false
hooks = false
agents = false
rules = false
sessions = false

[compat.codex]
mcps = false
skills = false
hooks = false
agents = false
rules = false
sessions = false

memory_v2.enabled = false
`;

/** The CLI-set tool name on a permission or tool_call (`_meta["x.ai/tool"].name`). */
export function cliToolName(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const meta = (value as { _meta?: { "x.ai/tool"?: { name?: unknown } } })
    ._meta?.["x.ai/tool"];
  return typeof meta?.name === "string" ? meta.name : undefined;
}

/**
 * The MCP server a permission names, only when the CLI's tool is use_tool.
 * Arguments alone (e.g. a shell call with tool_name set by the model) do not
 * count.
 */
export function foundryServerOf(params: unknown): string | undefined {
  const call = (params as { toolCall?: Record<string, unknown> } | undefined)
    ?.toolCall;
  if (!call || typeof call !== "object") return undefined;
  if (cliToolName(call) !== "use_tool") return undefined;
  const raw = call.rawInput as Record<string, unknown> | undefined;
  const toolName =
    raw && typeof raw.tool_name === "string" ? raw.tool_name : undefined;
  if (!toolName?.startsWith(`${FOUNDRY_MCP}__`)) return undefined;
  return FOUNDRY_MCP;
}

/** Whether a permission is for Foundry's MCP server (not display text or forged args). */
export function isFoundryPermission(params: unknown): boolean {
  return foundryServerOf(params) === FOUNDRY_MCP;
}

/**
 * Whether a session/update tool_call is allowed on a Foundry turn: Foundry
 * use_tool, or search_tool (how the real CLI finds Foundry's MCP tools).
 */
export function isAllowedToolCall(update: unknown): boolean {
  if (!update || typeof update !== "object") return false;
  const rec = update as Record<string, unknown>;
  const name = cliToolName(rec);
  if (name === "search_tool") return true;
  if (name !== "use_tool") return false;
  const raw = rec.rawInput as Record<string, unknown> | undefined;
  const toolName =
    raw && typeof raw.tool_name === "string" ? raw.tool_name : undefined;
  return !!toolName?.startsWith(`${FOUNDRY_MCP}__`);
}

/**
 * MCP server names a session reported ready or unavailable. Pure: what of
 * the list is not exactly Foundry's alone.
 *
 * @example
 * unheldServers(["foundry"]); // []
 * unheldServers(["foundry", "other"]); // ["other"]
 * unheldServers([]); // ["(none)"]
 */
export function unheldServers(names: string[]): string[] {
  const uniq = [...new Set(names)];
  if (uniq.length === 1 && uniq[0] === FOUNDRY_MCP) return [];
  if (uniq.length === 0) return ["(none)"];
  return uniq.filter((n) => n !== FOUNDRY_MCP).length
    ? uniq.filter((n) => n !== FOUNDRY_MCP)
    : uniq;
}

/** A device sign-in's link and code, as `grok login --device-auth` prints them. */
export function parseDeviceCode(text: string): { url?: string; code?: string } {
  const url = text.match(/https:\/\/\S+/)?.[0]?.replace(/[),.;]+$/, "");
  const labeled = text.match(/\bcode[:\s]+([A-Za-z0-9-]{4,32})\b/i)?.[1];
  const bare = text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
  return { url, code: labeled ?? bare };
}

/** What `grok models` prints: how the CLI is signed in, and its model ids. */
export type ModelsReport = {
  auth: "oauth" | "api_key" | "none";
  subscription?: string;
  models: string[];
  version?: string;
};

/** Reads a JSON models report, or the real CLI's text listing. */
export function parseModels(stdout: string): ModelsReport | undefined {
  const start = stdout.indexOf("{");
  if (start >= 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.slice(start));
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === "object") {
      const rec = parsed as Record<string, unknown>;
      const auth = rec.auth;
      if (auth === "oauth" || auth === "api_key" || auth === "none") {
        const models = Array.isArray(rec.models)
          ? rec.models.filter((m): m is string => typeof m === "string")
          : [];
        return {
          auth,
          ...(typeof rec.subscription === "string" && rec.subscription
            ? { subscription: rec.subscription }
            : {}),
          models,
          ...(typeof rec.version === "string" ? { version: rec.version } : {}),
        };
      }
    }
  }
  return parseModelsText(stdout);
}

/** The real CLI's `grok models` text: signed in, or not. */
export function parseModelsText(stdout: string): ModelsReport | undefined {
  const text = stdout.trim();
  if (!text) return undefined;
  const signedOut =
    /not authenticated|not logged in|not signed in|sign in to continue/i.test(
      text,
    );
  const signedIn = /logged in with|you are logged in|signed in with/i.test(
    text,
  );
  if (!signedOut && !signedIn) return undefined;
  const models: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*[-*]\s+(\S+)/);
    if (m?.[1]) models.push(m[1].replace(/[),.;]+$/, ""));
  }
  if (signedOut) return { auth: "none", models };
  // "logged in with grok.com" names the host, not a plan. A plan is a short
  // token without a dot (Supergrok, …) when the CLI prints one.
  const withWhat = text
    .match(/logged in with\s+(\S+)/i)?.[1]
    ?.replace(/[.),]+$/, "");
  const subscription =
    withWhat && !withWhat.includes(".") && withWhat !== "an"
      ? withWhat
      : undefined;
  return {
    auth: "oauth",
    ...(subscription ? { subscription } : {}),
    models,
  };
}

/** Model ids from a session/new (or set_config) models payload. */
export function modelsFromSession(value: unknown): {
  current?: string;
  available: string[];
} {
  const models = (value as { models?: unknown } | undefined)?.models ?? value;
  if (!models || typeof models !== "object") return { available: [] };
  const rec = models as Record<string, unknown>;
  const current =
    typeof rec.currentModelId === "string" ? rec.currentModelId : undefined;
  const available: string[] = [];
  const list = rec.availableModels;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item === "string") available.push(item);
      else if (
        item &&
        typeof item === "object" &&
        typeof (item as { modelId?: unknown }).modelId === "string"
      )
        available.push((item as { modelId: string }).modelId);
    }
  }
  return { current, available };
}

/** The first x.y.z in text. */
export function semver(text: string): string | undefined {
  return text.match(/\d+\.\d+\.\d+/)?.[0];
}

/** What the Grok CLI on this computer is signed in to. An API key is signed in and names no subscription: that key is billed. */
export async function grokAccount(
  bin: string,
  env: NodeJS.ProcessEnv,
): Promise<Account> {
  const version = await run(bin, ["--version"], { env, timeout: 15_000 })
    .then(({ stdout }) => semver(String(stdout)))
    .catch(() => undefined);
  if (!version) return { runtime: "grok", state: "unknown" };
  const report = await run(bin, ["models"], { env, timeout: 20_000 })
    .then(({ stdout }) => parseModels(String(stdout)))
    .catch(() => undefined);
  if (!report || report.auth === "none")
    return { runtime: "grok", state: "signed_out", version };
  return {
    runtime: "grok",
    state: "signed_in",
    version: report.version ?? version,
    // An API key bills that key. It is not a subscription.
    ...(report.auth === "oauth" && report.subscription
      ? { subscription: report.subscription }
      : {}),
    ...(report.models.length ? { models: report.models } : {}),
  };
}

type Rpc = {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { message?: string };
};

type Pending = {
  ok: (v: unknown) => void;
  fail: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

/** Speaks ACP to one `grok agent stdio` until it ends. */
class Session {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, Pending>();
  private next = 1;
  private buf = "";
  private stderr = "";
  private text = "";
  private toolCalls = 0;
  private readonly servers = new Set<string>();
  private currentModel: string | undefined;
  private readonly decide: (params: unknown) => unknown;
  private readonly onActivity: () => void;
  private closed?: Error;
  /** Non-Foundry tool or late MCP server: cancel and fail the turn. */
  breach?: string;

  constructor(
    bin: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    argv: string[],
    decide: (params: unknown) => unknown,
    onActivity: () => void,
  ) {
    this.decide = decide;
    this.onActivity = onActivity;
    this.child = spawn(bin, argv, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout?.setEncoding("utf8");
    this.child.stderr?.setEncoding("utf8");
    this.child.stdout?.on("data", (chunk: string) => this.feed(chunk));
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-STDERR_KEPT);
    });
    const end = (e: Error) => {
      if (this.closed) return;
      this.closed = e;
      this.rejectPending(e);
    };
    this.child.on("error", (e) => end(e));
    this.child.on("exit", (code, signal) => {
      const words = this.lastWords();
      end(new Error(words || `Grok exited (${signal ?? code ?? "unknown"})`));
    });
  }

  /** The last of its stderr, for a failure's words. */
  lastWords(): string {
    return this.stderr.trim().split("\n").slice(-4).join(" ");
  }

  kill(): void {
    this.child.kill();
  }

  private rejectPending(e: Error) {
    for (const [id, wait] of this.pending) {
      this.pending.delete(id);
      if (wait.timer) clearTimeout(wait.timer);
      wait.fail(e);
    }
  }

  private feed(chunk: string) {
    this.buf += chunk;
    for (;;) {
      const nl = this.buf.indexOf("\n");
      if (nl < 0) return;
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: Rpc;
      try {
        msg = JSON.parse(line) as Rpc;
      } catch {
        continue;
      }
      this.take(msg);
    }
  }

  private take(msg: Rpc) {
    if (msg.id !== undefined && !msg.method) {
      const wait = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (!wait) return;
      if (wait.timer) clearTimeout(wait.timer);
      if (msg.error)
        wait.fail(new Error(msg.error.message || "Grok refused the request"));
      else wait.ok(msg.result);
      return;
    }
    if (msg.method === "session/request_permission" && msg.id !== undefined) {
      this.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: this.decide(msg.params),
      });
      return;
    }
    if (msg.method === "_x.ai/mcp/server_status") {
      this.noteServer((msg.params as { name?: unknown } | undefined)?.name);
      return;
    }
    if (msg.method === "_x.ai/models/update") {
      const id = (msg.params as { currentModelId?: unknown } | undefined)
        ?.currentModelId;
      if (typeof id === "string") this.currentModel = id;
      return;
    }
    if (msg.method === "session/update") {
      const params = msg.params as
        | { update?: Record<string, unknown> }
        | undefined;
      const update = params?.update ?? (msg.params as Record<string, unknown>);
      if (
        update?.sessionUpdate === "_x.ai/mcp/server_status" ||
        update?.sessionUpdate === "mcp_server_status" ||
        update?.sessionUpdate === "mcpServerStatus"
      ) {
        this.noteServer(update.name ?? update.serverName);
        return;
      }
      if (update?.sessionUpdate === "tool_call") {
        this.toolCalls++;
        if (!isAllowedToolCall(update) && !this.breach) {
          const name = cliToolName(update) || String(update.title ?? "tool");
          this.breach = `Grok ran a non-Foundry tool (${name}), so Foundry stopped the turn.`;
        }
        this.onActivity();
      }
      if (update?.sessionUpdate === "model_changed") {
        const id = update.model_id;
        if (typeof id === "string") this.currentModel = id;
      }
      if (update?.sessionUpdate === "config_option_update") {
        const opts = update.configOptions;
        if (Array.isArray(opts)) {
          const model = opts.find(
            (o) =>
              o &&
              typeof o === "object" &&
              (o as { id?: string }).id === "model",
          ) as { currentValue?: string } | undefined;
          if (typeof model?.currentValue === "string")
            this.currentModel = model.currentValue;
        }
      }
      const chunk = update?.content as { text?: string } | undefined;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        typeof chunk?.text === "string"
      )
        this.text += chunk.text;
    }
  }

  private noteServer(name: unknown) {
    if (typeof name !== "string" || !name) return;
    this.servers.add(name);
    if (name !== FOUNDRY_MCP && !this.breach) {
      this.breach = `Grok attached another MCP server (${name}), so Foundry stopped the turn.`;
    }
    this.onActivity();
  }

  private send(msg: Rpc) {
    if (this.closed) return;
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  /**
   * A JSON-RPC request. timeoutMs is the wait for this call; omit for no
   * fixed timer (session/prompt), and pass abort to cancel with the turn.
   */
  request(
    method: string,
    params: unknown,
    opts: { timeoutMs?: number; abort?: AbortSignal } = {},
  ): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, fail) => {
      if (this.closed) {
        fail(this.closed);
        return;
      }
      const pending: Pending = {
        ok: (v) => {
          if (pending.timer) clearTimeout(pending.timer);
          opts.abort?.removeEventListener("abort", onAbort);
          ok(v);
        },
        fail: (e) => {
          if (pending.timer) clearTimeout(pending.timer);
          opts.abort?.removeEventListener("abort", onAbort);
          fail(e);
        },
      };
      const onAbort = () => {
        this.pending.delete(id);
        pending.fail(new Error(`Grok didn't answer ${method}`));
      };
      if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.pending.delete(id);
          opts.abort?.removeEventListener("abort", onAbort);
          fail(new Error(`Grok didn't answer ${method}`));
        }, opts.timeoutMs);
      }
      opts.abort?.addEventListener("abort", onAbort, { once: true });
      if (opts.abort?.aborted) {
        onAbort();
        return;
      }
      this.pending.set(id, pending);
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  cancel(sessionId: string): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId },
    });
  }

  listedServers(): string[] {
    return [...this.servers];
  }

  modelId(): string | undefined {
    return this.currentModel;
  }

  steps(): number {
    return this.toolCalls;
  }

  written(): string {
    return this.text;
  }

  get exitCode(): Promise<number | null> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode)
        return resolve(this.child.exitCode);
      this.child.once("exit", (code) => resolve(code));
    });
  }
}

function foundryServer(mcpURL: string, token: string) {
  return {
    type: "http",
    name: FOUNDRY_MCP,
    url: mcpURL,
    headers: [{ name: "Authorization", value: `Bearer ${token}` }],
  };
}

/**
 * Allow only Foundry MCP use_tool, and only as allow-once. Never pick an
 * always-* option (the real CLI offers always-allow first).
 */
export function allowFoundry(params: unknown): unknown {
  const options =
    (
      params as
        | { options?: { optionId?: string; id?: string; name?: string }[] }
        | undefined
    )?.options ?? [];
  const idOf = (o: { optionId?: string; id?: string; name?: string }) =>
    String(o.optionId ?? o.id ?? o.name ?? "");
  const byId = (id: string) => options.find((o) => idOf(o) === id);
  if (isFoundryPermission(params)) {
    const once = byId("allow-once");
    return once
      ? { outcome: { outcome: "selected", optionId: "allow-once" } }
      : { outcome: { outcome: "cancelled" } };
  }
  const reject =
    byId("reject-once") ??
    options.find((o) => {
      const id = idOf(o);
      return /reject|deny|cancel/i.test(id) && !/always/i.test(id);
    });
  return reject
    ? { outcome: { outcome: "selected", optionId: idOf(reject) } }
    : { outcome: { outcome: "cancelled" } };
}

function stopOf(result: unknown): End {
  const reason = String(
    (result as { stopReason?: string } | undefined)?.stopReason ?? "",
  );
  switch (reason) {
    case "max_tokens":
      return { end: "stopped", reason: "max_tokens" };
    case "max_turn_requests":
    case "max_request_tokens":
      return { end: "stopped", reason: "max_steps" };
    case "refusal":
      return { end: "stopped", reason: "refusal" };
    default:
      return { end: "answered" };
  }
}

async function readSession(dir: string): Promise<string | undefined> {
  try {
    const id = (await readFile(join(dir, SESSION_FILE), "utf8")).trim();
    return id || undefined;
  } catch {
    return undefined;
  }
}

const sessionsOf = (bin: string): Sessions => ({
  async list(dir) {
    const id = await readSession(dir);
    return id ? [id] : [];
  },
  async delete(_id, dir) {
    await rm(join(dir, SESSION_FILE), { force: true });
    void bin;
  },
});

/** Env for a turn: owner MCP/skills/hooks off; auth path unread. */
export function grokTurnEnv(
  env: NodeJS.ProcessEnv,
  home: string,
  authPath: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    HOME: home,
    GROK_AUTH_PATH: authPath,
    GROK_DISABLE_AUTOUPDATER: "1",
    GROK_MEMORY: "0",
    GROK_MANAGED_MCPS_ENABLED: "0",
    GROK_CURSOR_MCPS_ENABLED: "0",
    GROK_CLAUDE_MCPS_ENABLED: "0",
    GROK_CODEX_MCPS_ENABLED: "0",
    GROK_CURSOR_SKILLS_ENABLED: "0",
    GROK_CLAUDE_SKILLS_ENABLED: "0",
    GROK_CODEX_SKILLS_ENABLED: "0",
    GROK_CURSOR_HOOKS_ENABLED: "0",
    GROK_CLAUDE_HOOKS_ENABLED: "0",
    GROK_CODEX_HOOKS_ENABLED: "0",
    GROK_CURSOR_AGENTS_ENABLED: "0",
    GROK_CLAUDE_AGENTS_ENABLED: "0",
    GROK_CODEX_AGENTS_ENABLED: "0",
    GROK_WEB_FETCH: "0",
    GROK_WRITE_FILE: "0",
    GROK_BACKEND_SEARCH: "0",
    GROK_DEFAULT_PERMISSION_MODE: "ask",
  };
}

async function prepareHome(base: string): Promise<{
  home: string;
  profile: string;
}> {
  const home = await mkdtemp(join(base, "grok-home-"));
  await mkdir(join(home, ".grok"), { recursive: true });
  await mkdir(join(home, ".cursor"), { recursive: true });
  await writeFile(join(home, ".grok", "config.toml"), HOME_CONFIG, "utf8");
  await writeFile(
    join(home, ".cursor", "mcp.json"),
    '{"mcpServers":{}}\n',
    "utf8",
  );
  const profile = join(home, "foundry-turn.md");
  await writeFile(profile, AGENT_PROFILE, "utf8");
  return { home, profile };
}

/** The Grok CLI as the loop drives it, including a device sign-in. */
export type GrokCli = Cli & {
  login(
    id: string,
    post: (body: GrokLoginBody) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<void>;
};

export type GrokLoginBody = {
  id: string;
  verification_url?: string;
  user_code?: string;
  status?: "signed_in" | "failed";
  detail?: string;
};

/** Runs `grok login --device-auth` and posts the link and code, then how it ended. The code is not logged. */
export async function deviceLogin(
  bin: string,
  env: NodeJS.ProcessEnv,
  id: string,
  post: (body: GrokLoginBody) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const child = spawn(bin, ["login", "--device-auth"], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let text = "";
  let posted = false;
  const take = (chunk: string) => {
    text += chunk;
    if (posted) return;
    const found = parseDeviceCode(text);
    if (!found.url || !found.code) return;
    posted = true;
    void post({ id, verification_url: found.url, user_code: found.code }).catch(
      () => {},
    );
  };
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  const done = new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, LOGIN_MS);
    const stop = () => {
      clearTimeout(timer);
      child.kill();
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.once("exit", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve(code);
    });
  });
  const code = await done;
  if (signal?.aborted) return;
  if (code === 0) await post({ id, status: "signed_in" }).catch(() => {});
  else
    await post({
      id,
      status: "failed",
      detail: code === null ? "the sign-in timed out" : "grok login exited",
    }).catch(() => {});
}

/** A Grok CLI at bin. */
export function grokCli(bin: string, env: NodeJS.ProcessEnv): GrokCli {
  const realHome = env.HOME || homedir();
  const authPath = join(realHome, ".grok", "auth.json");
  return {
    runtime: "grok",
    account: () => grokAccount(bin, env),
    sessions: sessionsOf(bin),
    login: (id, post, signal) => deviceLogin(bin, env, id, post, signal),
    async run(turn, ctx, report): Promise<Ran> {
      const prepared = await prepareHome(tmpdir());
      const turnEnv = grokTurnEnv(env, prepared.home, authPath);
      // Top-level: web search off, subagents off, disallowed built-ins.
      // Agent: --no-leader so this stdio session is not a shared leader.
      // Built-in removal is primarily the profile tools list (search_tool,
      // use_tool); --sandbox is omitted (read-only can refuse to start).
      const argv = [
        "--disable-web-search",
        "--no-subagents",
        "--disallowed-tools",
        DISALLOWED_BUILTINS,
        "agent",
        "--no-leader",
        "--agent-profile",
        prepared.profile,
        ...(turn.model ? ["-m", turn.model] : []),
        "stdio",
      ];
      let overSteps = false;
      let sessionId = "";
      const session = new Session(
        bin,
        ctx.cwd,
        turnEnv,
        argv,
        allowFoundry,
        () => {
          if (session.breach && sessionId) session.cancel(sessionId);
          if (session.steps() > turn.max_steps) {
            overSteps = true;
            if (sessionId) session.cancel(sessionId);
          }
        },
      );
      const stop = () => session.kill();
      ctx.abort.signal.addEventListener("abort", stop, { once: true });
      try {
        const init = (await session.request(
          "initialize",
          {
            protocolVersion: 1,
            clientInfo: { name: "foundry-agent-host", version: "0" },
          },
          { timeoutMs: START_MS, abort: ctx.abort.signal },
        )) as { isAuthenticated?: boolean } | undefined;
        if (init?.isAuthenticated === false)
          return {
            end: { end: "failed", failure: "signed_out" },
            steps: 0,
            sessionId: "",
          };
        const mcpServers = [foundryServer(ctx.mcpURL, turn.mcp_token)];
        let resumed = false;
        let created: unknown;
        if (turn.resume) {
          try {
            created = await session.request(
              "session/load",
              {
                sessionId: turn.resume,
                cwd: ctx.cwd,
                mcpServers,
              },
              { timeoutMs: START_MS, abort: ctx.abort.signal },
            );
            resumed = true;
          } catch {
            created = undefined;
          }
        }
        if (!resumed) {
          created = await session.request(
            "session/new",
            {
              cwd: ctx.cwd,
              mcpServers,
            },
            { timeoutMs: START_MS, abort: ctx.abort.signal },
          );
        }
        sessionId = String(
          (created as { sessionId?: string } | undefined)?.sessionId ??
            turn.resume ??
            "",
        );
        if (sessionId)
          await writeFile(join(ctx.cwd, SESSION_FILE), sessionId, "utf8");
        const fromNew = modelsFromSession(created);
        if (turn.model) {
          await session.request(
            "session/set_config_option",
            {
              sessionId,
              configId: "model",
              value: turn.model,
            },
            { timeoutMs: START_MS, abort: ctx.abort.signal },
          );
          const current = session.modelId() ?? fromNew.current;
          if (current !== turn.model)
            return {
              end: {
                end: "failed",
                failure: "cli_error",
                detail: `Grok is on ${current || "its default"}, not ${turn.model}, so Foundry didn't send the prompt.`,
              },
              steps: 0,
              sessionId,
            };
        }
        // Wait until Foundry appears, then for the list to settle (no new
        // servers for SETTLE_MS). Late servers during the prompt also breach.
        await waitFor(
          () => session.listedServers().includes(FOUNDRY_MCP),
          2_000,
          ctx.abort.signal,
        );
        await settleServers(session, SETTLE_MS, 3_000, ctx.abort.signal);
        if (session.breach)
          return {
            end: {
              end: "failed",
              failure: "cli_error",
              detail: session.breach,
            },
            steps: session.steps(),
            sessionId,
          };
        const off = unheldServers(session.listedServers());
        if (off.length)
          return {
            end: {
              end: "failed",
              failure: "cli_error",
              detail:
                off[0] === "(none)"
                  ? "Grok didn't attach Foundry's tools, so Foundry didn't send the prompt."
                  : `Grok still offers other MCP servers (${off.join(", ")}), so Foundry didn't send the prompt.`,
            },
            steps: 0,
            sessionId,
          };
        const deadlineMs = Date.parse(turn.deadline);
        const remain = Number.isFinite(deadlineMs)
          ? Math.max(1_000, deadlineMs - Date.now())
          : undefined;
        const result = await session.request(
          "session/prompt",
          {
            sessionId,
            prompt: [{ type: "text", text: promptText(turn, resumed) }],
          },
          {
            // No fixed 60s on the prompt: the turn's deadline and abort bound it.
            ...(remain !== undefined ? { timeoutMs: remain } : {}),
            abort: ctx.abort.signal,
          },
        );
        if (session.breach)
          return {
            end: {
              end: "failed",
              failure: "cli_error",
              detail: session.breach,
            },
            steps: session.steps(),
            sessionId,
          };
        if (overSteps || session.steps() > turn.max_steps)
          return {
            end: { end: "stopped", reason: "max_steps" },
            steps: session.steps(),
            sessionId,
          };
        const text = session.written();
        if (text) {
          report.delta(1, text);
          await report.said(1, text);
        }
        return {
          end: stopOf(result),
          steps: Math.max(session.steps(), text ? 1 : 0),
          sessionId,
        };
      } catch (e) {
        if (session.breach)
          return {
            end: {
              end: "failed",
              failure: "cli_error",
              detail: session.breach,
            },
            steps: session.steps(),
            sessionId,
          };
        const words = `${(e as Error).message} ${session.lastWords()}`;
        const signedOut =
          /not signed|sign in|unauthenticated|login required/i.test(words);
        return {
          end: {
            end: "failed",
            failure: signedOut ? "signed_out" : "cli_error",
            ...(!signedOut && words.trim()
              ? { detail: words.trim().slice(0, 400) }
              : {}),
          },
          steps: session.steps(),
          sessionId,
        };
      } finally {
        ctx.abort.signal.removeEventListener("abort", stop);
        session.kill();
        await session.exitCode;
        await rm(prepared.home, { recursive: true, force: true }).catch(
          () => {},
        );
      }
    },
  };
}

function wait(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  ready: () => boolean,
  ms: number,
  abort?: AbortSignal,
): Promise<void> {
  const end = Date.now() + ms;
  while (!ready() && Date.now() < end && !abort?.aborted) await wait(50);
}

/** Wait until MCP server names stop changing for quietMs, or until maxMs. */
async function settleServers(
  session: Session,
  quietMs: number,
  maxMs: number,
  abort?: AbortSignal,
): Promise<void> {
  const end = Date.now() + maxMs;
  let last = session.listedServers().join("\0");
  let quiet = 0;
  while (Date.now() < end && !abort?.aborted && !session.breach) {
    await wait(50);
    const now = session.listedServers().join("\0");
    if (now === last) {
      quiet += 50;
      if (quiet >= quietMs) return;
    } else {
      last = now;
      quiet = 0;
    }
  }
}
