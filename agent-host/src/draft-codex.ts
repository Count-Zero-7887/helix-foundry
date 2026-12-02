import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AppServer,
  LOCKED,
  MIN_CODEX,
  atLeast,
  codexAccount,
  unheld,
} from "./codex.ts";
import {
  draftMessage,
  type DraftRequest,
  type DraftResult,
} from "./draft-message.ts";

// Start without shell, network tools, plugins, hooks, user/project instructions,
// or an execution environment. Only the official CLI can use its saved login.
const SETTINGS = [
  ...LOCKED,
  ["features.apps", false],
  ["features.plugins", false],
  ["features.code_mode", false],
  ["features.code_mode_host", false],
  ["features.skill_mcp_dependency_install", false],
  ["features.shell_snapshot", false],
  ["features.shell_snapshot_v2", false],
  ["features.omit_skill_descriptions", true],
  ["project_doc_max_bytes", 0],
  ["include_environment_context", false],
  ["history.persistence", "none"],
  ["analytics.enabled", false],
  ["otel.exporter", "none"],
  ["otel.trace_exporter", "none"],
  ["otel.metrics_exporter", "none"],
  ["otel.log_user_prompt", false],
  ["otel.log_agent_responses", false],
  ["model_provider", "openai"],
  ["chatgpt_base_url", "https://chatgpt.com/backend-api/"],
] as const;
const args = [
  ...SETTINGS.flatMap(([k, v]) => ["-c", k + "=" + JSON.stringify(v)]),
  "-c",
  "notify=[]",
];
const envKeys = [
  "HOME",
  "CODEX_HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SystemRoot",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
];

// Fail closed when a managed policy introduces a tool, endpoint or stronger sandbox.
export function draftIsolation(config: any) {
  if (!config || unheld(config).length) return false;
  if (
    !SETTINGS.slice(LOCKED.length).every(
      ([k, v]) => k.split(".").reduce((o, key) => o?.[key], config) === v,
    )
  )
    return false;
  return (
    Object.values(config.mcp_servers ?? {}).every(
      (m: any) => m?.enabled === false,
    ) &&
    Array.isArray(config.notify) &&
    config.notify.length === 0 &&
    !config.openai_base_url &&
    !config.model_providers?.openai &&
    !config.model_catalog_json &&
    !config.model_instructions_file &&
    !config.developer_instructions &&
    !config.instructions
  );
}

export function isolatedThread(thread: any): boolean {
  return (
    typeof thread?.thread?.id === "string" &&
    !!thread.thread.id &&
    thread.modelProvider === "openai" &&
    thread.sandbox?.networkAccess === false &&
    !unheld(undefined, thread).length &&
    Array.isArray(thread.instructionSources) &&
    thread.instructionSources.length === 0
  );
}

/** Resolve the model on an isolated thread before supplying any source data. */
export async function openDraftThread(
  server: Pick<AppServer, "request">,
  cwd: string,
  instructions: string,
  model?: string,
): Promise<{ id: string; model?: string } | undefined> {
  if (model !== undefined && !model.trim()) return undefined;
  const thread = await server.request("thread/start", {
    cwd,
    ephemeral: true,
    modelProvider: "openai",
    ...(model === undefined ? {} : { model }),
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    sandbox: "read-only",
    environments: [],
    selectedCapabilityRoots: [],
    dynamicTools: [],
    baseInstructions: instructions,
    developerInstructions: instructions,
  });
  if (
    !isolatedThread(thread) ||
    (model !== undefined && thread.model !== model)
  )
    return undefined;
  return { id: thread.thread.id, model: thread.model };
}

export function isolatedInventory(
  servers: Record<string, { enabled?: boolean }>,
  inventory: any,
): boolean {
  return (
    Array.isArray(inventory?.data) &&
    !inventory.nextCursor &&
    inventory.data.every(
      (m: any) =>
        typeof m?.name === "string" &&
        servers[m.name]?.enabled === false &&
        m.runtimeStatus === "disabled" &&
        m.tools &&
        Object.keys(m.tools).length === 0 &&
        Array.isArray(m.resources) &&
        m.resources.length === 0 &&
        Array.isArray(m.resourceTemplates) &&
        m.resourceTemplates.length === 0,
    )
  );
}

export async function runDraft(
  codex: string,
  env: NodeJS.ProcessEnv,
  request: DraftRequest,
  stop: AbortSignal,
  ask = false,
): Promise<DraftResult> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(300_000)]);
  const dir = await mkdtemp(join(tmpdir(), "foundry-draft-"));
  const cleanEnv = Object.fromEntries(
    envKeys.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]!]])),
  );
  let server: AppServer | undefined;
  const abort = () => {
    if (server) void server.close();
  };
  signal.addEventListener("abort", abort, { once: true });
  let running = false;
  try {
    const model = env.FOUNDRY_DRAFT_MODEL;
    const message = draftMessage(request, model, ask);
    signal.throwIfAborted();
    // Empty TOML tables merge with personal configuration. Discover server
    // names before creating any thread, then individually override each one.
    server = new AppServer(codex, args, dir, cleanEnv, true);
    const version = await server.initialize();
    if (!version || !atLeast(version, MIN_CODEX))
      return { error: "unavailable" };
    const read = await server.request("config/read", {
      cwd: dir,
      includeLayers: false,
    });
    const names = Object.keys(read?.config?.mcp_servers ?? {});
    if (names.some((n) => !/^[\w-]+$/.test(n))) return { error: "unavailable" };
    await server.close();
    signal.throwIfAborted();
    server = new AppServer(
      codex,
      [
        ...args,
        ...names.flatMap((n) => ["-c", "mcp_servers." + n + ".enabled=false"]),
      ],
      dir,
      cleanEnv,
      true,
    );
    await server.initialize();
    const effective = await server.request("config/read", {
      cwd: dir,
      includeLayers: false,
    });
    if (!draftIsolation(effective?.config)) return { error: "unavailable" };
    const account = codexAccount(
      await server.request("account/read", { refreshToken: false }),
    );
    if (account.state !== "signed_in" || !account.subscription)
      return { error: "unavailable" };
    const thread = await openDraftThread(
      server,
      dir,
      message.instructions,
      model,
    );
    if (!thread) return { error: "unavailable" };
    const threadId = thread.id;
    const inventory = await server.request("mcpServerStatus/list", {
      threadId,
      limit: 100,
    });
    if (!isolatedInventory(effective.config.mcp_servers ?? {}, inventory))
      return { error: "unavailable" };
    signal.throwIfAborted();
    running = true;
    const answer = await readDraftTurn(server, threadId, {
      threadId,
      ...(model === undefined ? {} : { model }),
      environments: [],
      input: [{ type: "text", text: message.prompt, text_elements: [] }],
      outputSchema: message.schema,
    });
    if (signal.aborted || !answer)
      return { error: signal.aborted ? "cancelled" : "failed" };
    const result = message.decode(answer.text);
    if ("message" in result) result.usage = answer.usage;
    return Buffer.byteLength(JSON.stringify(result)) <= 2 * 1024 * 1024
      ? result
      : { error: "failed" };
  } catch {
    return {
      error: signal.aborted ? "cancelled" : running ? "failed" : "unavailable",
    };
  } finally {
    signal.removeEventListener("abort", abort);
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

// An ephemeral thread belongs to one model call. Its total is the billable
// input/output across that call. Usage and turn completion can arrive in either
// order. Never substitute the model's maximum token allowance for a reading.
type TurnAnswer = {
  text: string;
  usage: { prompt_tokens: number; completion_tokens: number };
};
type Event = { method?: string; params?: any };
type DraftServer = Pick<AppServer, "on" | "request" | "close">;
export async function readDraftTurn(
  server: DraftServer,
  threadId: string,
  start: { model?: string; [key: string]: unknown },
  usageWaitMs = 2000,
): Promise<TurnAnswer | undefined> {
  let turnId: string | undefined;
  let text = "";
  let usage: TurnAnswer["usage"] | undefined;
  let completed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish!: (answer?: TurnAnswer) => void;
  const done = new Promise<TurnAnswer | undefined>((resolve) => {
    finish = resolve;
  });
  const early: Event[] = [];
  const receive = (event: Event) => {
    if (event.method === "helper/exited") return finish();
    const p = event.params;
    if (
      p?.threadId !== threadId ||
      ![
        "turn/completed",
        "model/rerouted",
        "thread/tokenUsage/updated",
        "item/started",
        "item/completed",
      ].includes(event.method ?? "")
    )
      return;
    if (!turnId) {
      if (early.length >= 64) {
        void server.close();
        return finish();
      }
      early.push(event);
      return;
    }
    const id = event.method === "turn/completed" ? p.turn?.id : p.turnId;
    if (id !== turnId) return;
    switch (event.method) {
      case "model/rerouted":
        if (start.model && p.toModel !== start.model) {
          void server.close();
          return finish();
        }
        break;
      case "thread/tokenUsage/updated": {
        const counts = p.tokenUsage?.total;
        if (
          Number.isSafeInteger(counts?.inputTokens) &&
          counts.inputTokens > 0 &&
          Number.isSafeInteger(counts.outputTokens) &&
          counts.outputTokens > 0
        )
          usage = {
            prompt_tokens: counts.inputTokens,
            completion_tokens: counts.outputTokens,
          };
        break;
      }
      case "turn/completed":
        if (p.turn.status !== "completed") return finish();
        completed = true;
        timer ??= setTimeout(() => finish(), usageWaitMs);
        break;
      default:
        if (
          !["userMessage", "agentMessage", "reasoning"].includes(p.item?.type)
        ) {
          void server.close();
          return finish();
        }
        if (
          event.method === "item/completed" &&
          p.item.type === "agentMessage" &&
          p.item.phase !== "commentary"
        )
          text = p.item.text;
    }
    if (completed && usage && text) finish({ text, usage });
  };
  const unsubscribe = server.on(receive);
  try {
    turnId = (await server.request("turn/start", start))?.turn?.id;
    if (!turnId) return undefined;
    for (const event of early) receive(event);
    return await done;
  } finally {
    unsubscribe();
    clearTimeout(timer);
  }
}
