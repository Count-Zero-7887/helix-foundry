// One turn on the Grok CLI the person signed in to: `grok agent stdio`,
// spoken to over ACP (JSON-RPC on stdin and stdout). The CLI writes
// ~/.grok/auth.json itself; this helper never reads, copies or forwards it.
//
// Each turn, in the thread's empty directory:
//   - Foundry's MCP server, named foundry, with the turn's hxr_ token;
//   - the thread's session resumed, and the workspace's model when one is set;
//   - every permission that is not a Foundry MCP tool denied;
//   - the session's tools read before the first prompt. A shell, file write
//     or web tool still offered ends the turn, and the model is not called.
// The user's other MCP servers, skills and hooks are not passed. There is
// no --always-approve.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type { Sessions } from "./config.ts";
import type { Account, End, Turn } from "./foundry.ts";
import { promptText, type Cli, type Ran, type Reporter } from "./runtime.ts";

const run = promisify(execFile);

/** The oldest Grok CLI the helper runs: the first that speaks `grok agent stdio`. Foundry holds the same floor (agent.MinGrokVersion). */
export const MIN_GROK = "0.2.101";

/** Foundry's MCP server as the session names it. Foundry's system prompt names it too. */
export const FOUNDRY_MCP = "foundry";

/** The file a thread's directory keeps its Grok session id in. Not ~/.grok. */
const SESSION_FILE = "grok-session";

/** How long the CLI has to start and answer one request. */
const START_MS = 60_000;

/** How long a device sign-in is allowed to wait for the person. */
const LOGIN_MS = 10 * 60_000;

const STDERR_KEPT = 4096;

const DANGER =
  /(?:^|[^a-z])(bash|shell|execute|exec|edit|write|webfetch|websearch|web_fetch|web_search|apply_patch|computer)(?:[^a-z]|$)/i;

/** A tool name that is a shell, a file write or the web, and not Foundry's. */
export function dangerousTool(name: string): boolean {
  if (/foundry|helix_foundry/i.test(name)) return false;
  return DANGER.test(name);
}

/** Names of tools a value lists, under tools or availableCommands. */
export function toolNames(value: unknown): string[] {
  const names: string[] = [];
  const from = (v: unknown) => {
    if (!Array.isArray(v)) return;
    for (const item of v) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { name?: unknown }).name === "string"
      )
        names.push((item as { name: string }).name);
    }
  };
  const walk = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item);
      return;
    }
    const rec = v as Record<string, unknown>;
    for (const key of ["tools", "availableCommands", "available_commands"])
      if (key in rec) from(rec[key]);
    for (const child of Object.values(rec))
      if (child && typeof child === "object") walk(child);
  };
  walk(value);
  return names;
}

/** A device sign-in's link and code, as `grok login --device-auth` prints them. */
export function parseDeviceCode(text: string): { url?: string; code?: string } {
  const url = text.match(/https:\/\/\S+/)?.[0]?.replace(/[),.;]+$/, "");
  const labeled = text.match(/\bcode[:\s]+([A-Za-z0-9-]{4,32})\b/i)?.[1];
  const bare = text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
  return { url, code: labeled ?? bare };
}

/** What `grok models` prints when it is JSON: how the CLI is signed in, and its model ids. */
export type ModelsReport = {
  auth: "oauth" | "api_key" | "none";
  subscription?: string;
  models: string[];
  version?: string;
};

export function parseModels(stdout: string): ModelsReport | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const rec = parsed as Record<string, unknown>;
  const auth = rec.auth;
  if (auth !== "oauth" && auth !== "api_key" && auth !== "none")
    return undefined;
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

/** Speaks ACP to one `grok agent stdio` until it ends. */
class Session {
  private readonly child: ChildProcess;
  private readonly pending = new Map<
    number,
    { ok: (v: unknown) => void; fail: (e: Error) => void }
  >();
  private next = 1;
  private buf = "";
  private stderr = "";
  private tools: string[] = [];
  private text = "";
  private readonly onTools: Array<(names: string[]) => void> = [];

  private readonly decide: (params: unknown) => unknown;

  constructor(
    bin: string,
    cwd: string,
    env: NodeJS.ProcessEnv,
    decide: (params: unknown) => unknown,
  ) {
    this.decide = decide;
    this.child = spawn(bin, ["agent", "stdio"], {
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
  }

  /** The last of its stderr, for a failure's words. */
  lastWords(): string {
    return this.stderr.trim().split("\n").slice(-4).join(" ");
  }

  kill(): void {
    this.child.kill();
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
    if (msg.method === "session/update") {
      const params = msg.params as
        | { update?: Record<string, unknown> }
        | undefined;
      const update = params?.update ?? (msg.params as Record<string, unknown>);
      const listed = toolNames(update);
      if (listed.length) {
        this.tools = listed;
        for (const fn of this.onTools.splice(0)) fn(listed);
      }
      const chunk = update?.content as { text?: string } | undefined;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        typeof chunk?.text === "string"
      )
        this.text += chunk.text;
    }
  }

  private send(msg: Rpc) {
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  request(method: string, params: unknown): Promise<unknown> {
    const id = this.next++;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        fail(new Error(`Grok didn't answer ${method}`));
      }, START_MS);
      this.pending.set(id, {
        ok: (v) => {
          clearTimeout(timer);
          ok(v);
        },
        fail: (e) => {
          clearTimeout(timer);
          fail(e);
        },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** Tools already listed, or the next list, or nothing within the wait. */
  async listedTools(already: unknown, waitMs: number): Promise<string[]> {
    const names = toolNames(already);
    if (names.length || this.tools.length) return names.length ? names : this.tools;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.tools), waitMs);
      this.onTools.push((got) => {
        clearTimeout(timer);
        resolve(got);
      });
    });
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

function allowFoundry(params: unknown): unknown {
  const call = (params as { toolCall?: Record<string, unknown> } | undefined)
    ?.toolCall;
  const name = String(call?.title ?? call?.name ?? call?.toolName ?? "");
  const options =
    (
      params as
        | { options?: { optionId?: string; id?: string; name?: string }[] }
        | undefined
    )?.options ?? [];
  const idOf = (o: { optionId?: string; id?: string; name?: string }) =>
    String(o.optionId ?? o.id ?? o.name ?? "");
  const allow = /foundry|helix_foundry/i.test(name) && !dangerousTool(name);
  const pick = (re: RegExp) => options.find((o) => re.test(idOf(o)));
  const chosen = allow
    ? pick(/allow|approve|accept/i)
    : pick(/reject|deny|cancel/i);
  return chosen
    ? { outcome: { outcome: "selected", optionId: idOf(chosen) } }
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
  if (code === 0)
    await post({ id, status: "signed_in" }).catch(() => {});
  else
    await post({
      id,
      status: "failed",
      detail: code === null ? "the sign-in timed out" : "grok login exited",
    }).catch(() => {});
}

/** A Grok CLI at bin. */
export function grokCli(bin: string, env: NodeJS.ProcessEnv): GrokCli {
  return {
    runtime: "grok",
    account: () => grokAccount(bin, env),
    sessions: sessionsOf(bin),
    login: (id, post, signal) => deviceLogin(bin, env, id, post, signal),
    async run(turn, ctx, report): Promise<Ran> {
      const session = new Session(bin, ctx.cwd, env, allowFoundry);
      const stop = () => session.kill();
      ctx.abort.signal.addEventListener("abort", stop, { once: true });
      try {
        const init = (await session.request("initialize", {
          protocolVersion: 1,
          clientInfo: { name: "foundry-agent-host", version: "0" },
        })) as { isAuthenticated?: boolean } | undefined;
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
            created = await session.request("session/load", {
              sessionId: turn.resume,
              cwd: ctx.cwd,
              mcpServers,
            });
            resumed = true;
          } catch {
            created = undefined;
          }
        }
        if (!resumed) {
          created = await session.request("session/new", {
            cwd: ctx.cwd,
            mcpServers,
            ...(turn.model ? { model: turn.model } : {}),
          });
        }
        const sessionId = String(
          (created as { sessionId?: string } | undefined)?.sessionId ??
            turn.resume ??
            "",
        );
        if (sessionId)
          await writeFile(join(ctx.cwd, SESSION_FILE), sessionId, "utf8");
        const tools = await session.listedTools(created, 2_000);
        const danger = tools.filter(dangerousTool);
        if (danger.length || tools.length === 0)
          return {
            end: {
              end: "failed",
              failure: "cli_error",
              detail: danger.length
                ? `Grok still offers ${danger.join(", ")}, so Foundry didn't send the prompt.`
                : "Grok didn't list this session's tools, so Foundry didn't send the prompt.",
            },
            steps: 0,
            sessionId,
          };
        const result = await session.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: promptText(turn, resumed) }],
        });
        const text = session.written();
        if (text) {
          report.delta(1, text);
          await report.said(1, text);
        }
        return { end: stopOf(result), steps: text ? 1 : 0, sessionId };
      } catch (e) {
        const words = `${(e as Error).message} ${session.lastWords()}`;
        const signedOut = /not signed|sign in|unauthenticated|login required/i.test(
          words,
        );
        return {
          end: {
            end: "failed",
            failure: signedOut ? "signed_out" : "cli_error",
            ...(!signedOut && words.trim()
              ? { detail: words.trim().slice(0, 400) }
              : {}),
          },
          steps: 0,
          sessionId: "",
        };
      } finally {
        ctx.abort.signal.removeEventListener("abort", stop);
        session.kill();
        await session.exitCode;
      }
    },
  };
}
