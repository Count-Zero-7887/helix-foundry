import assert from "node:assert/strict";
import { test } from "node:test";
import { draftMessage, type DraftRequest } from "../src/draft-message.ts";
import {
  isolatedThread,
  isolatedInventory,
  openDraftThread,
} from "../src/draft-codex.ts";
import { serveDrafts } from "../src/draft-poll.ts";
import { Foundry, FoundryError, type DraftJob } from "../src/foundry.ts";

const base: DraftRequest = {
  model: "chatgpt-subscription",
  messages: [{ role: "user", content: "Look up N1." }],
};
const params = {
  type: "object",
  properties: { code: { type: "string" } },
  required: ["code"],
  additionalProperties: false,
};
const tool: NonNullable<DraftRequest["tools"]>[number] = {
  type: "function",
  function: { name: "lookup", parameters: params },
};
const withTools = { ...base, tools: [tool] };
const reply = (value: unknown) => JSON.stringify({ reply: value });
const calls = (name = "lookup", args = '{"code":"N1"}') => ({
  tool_calls: [{ name, arguments: args }],
});
const job: DraftJob = {
  job_id: "id",
  generation_id: "generation",
  workspace_id: "workspace",
  request: base,
};

test("only a pinned helper advertises Ask on its authenticated claim", async (t) => {
  const bodies: unknown[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    },
  );
  for (const pin of [
    undefined,
    "",
    base.model,
    "invalid pin",
    "gpt-6.2-astra",
  ]) {
    const helper = new Foundry("http://127.0.0.1", "test-token", pin);
    await helper.claimDraft(new AbortController().signal);
  }
  assert.deepEqual(bodies, [{}, {}, {}, {}, { ask_model: "gpt-6.2-astra" }]);
});

test("Ask requires an explicit matching pin while generation keeps its alias", () => {
  const named = { ...base, model: "gpt-6.2-astra" };
  for (const pin of [
    undefined,
    "",
    base.model,
    "invalid pin",
    "different-model",
  ]) {
    assert.throws(() => draftMessage(named, pin, true));
    assert.throws(() => draftMessage(base, pin, true));
  }
  assert.throws(() => draftMessage(base, named.model, true));
  assert.throws(() => draftMessage(named));
  assert.deepEqual(
    JSON.parse(draftMessage(named, named.model, true).prompt).messages,
    base.messages,
  );
  assert.deepEqual(
    JSON.parse(draftMessage(base).prompt).messages,
    base.messages,
  );
  assert.deepEqual(
    JSON.parse(draftMessage(base, named.model).prompt).messages,
    base.messages,
  );
});

test("proposals have unique IDs and exact validated arguments for Foundry", () => {
  const { decode, prompt } = draftMessage({
    ...withTools,
    tool_choice: { type: "function", function: { name: "lookup" } },
  });
  assert.deepEqual(JSON.parse(prompt).tools[0].function.parameters, params);
  const result = decode(reply(calls()));
  assert.ok("message" in result);
  assert.equal(result.message.content, null);
  assert.deepEqual(result.message.tool_calls?.[0]?.function, {
    name: "lookup",
    arguments: '{"code":"N1"}',
  });
  assert.ok(result.message.tool_calls?.[0]?.id.startsWith("call_"));
  for (const candidate of [
    { content: "fake" },
    calls("shell"),
    calls("lookup", "[]"),
    calls("lookup", "{}"),
    calls("lookup", '{"code":3}'),
    calls("lookup", '{"code":"N1","bogus":true}'),
    calls("lookup", "bad"),
  ])
    assert.throws(() => decode(reply(candidate)));
});

test("none, required, named, parallel and structured content obey the caller's choices", () => {
  assert.throws(() => draftMessage({ ...base, tool_choice: "required" }));
  assert.throws(() =>
    draftMessage({
      ...withTools,
      tool_choice: { type: "function", function: { name: "missing" } },
    }),
  );
  assert.throws(() =>
    draftMessage({ ...withTools, tool_choice: "none" }).decode(reply(calls())),
  );
  assert.throws(() =>
    draftMessage({
      ...withTools,
      tool_choice: "required",
      parallel_tool_calls: false,
    }).decode(
      reply({ tool_calls: [...calls().tool_calls, ...calls().tool_calls] }),
    ),
  );
  assert.deepEqual(draftMessage(withTools).decode(reply({ content: "done" })), {
    message: { content: "done" },
  });
  const format = {
    type: "json_schema" as const,
    json_schema: { schema: params },
  };
  const validated = draftMessage({ ...base, response_format: format });
  assert.deepEqual(validated.schema, params);
  assert.deepEqual(validated.decode('{"code":"N1"}'), {
    message: { content: '{"code":"N1"}' },
  });
  assert.throws(() => validated.decode('{"other":"N1"}'));
  const both = draftMessage({ ...withTools, response_format: format });
  assert.deepEqual(both.decode(reply({ content: '{"code":"N1"}' })), {
    message: { content: '{"code":"N1"}' },
  });
  assert.throws(() => both.decode(reply({ content: "{}" })));
});

test("the full transcript carries real tool results into the next step", () => {
  const transcript = [
    ...base.messages,
    {
      role: "assistant",
      tool_calls: [
        {
          id: "only-this-id",
          type: "function",
          function: { name: "lookup", arguments: '{"code":"N1"}' },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "only-this-id",
      content: "synthetic evidence",
    },
  ];
  assert.deepEqual(
    JSON.parse(draftMessage({ ...base, messages: transcript }).prompt).messages,
    transcript,
  );
});

test("polling distinguishes legacy Generate from Ask and finishes each once", async () => {
  const astraJob = {
    ...job,
    ask: true,
    request: { ...base, model: "gpt-6.2-astra" },
  };
  for (const queued of [job, astraJob]) {
    const stop = new AbortController();
    let claims = 0;
    const active: string[] = [];
    const inferred: unknown[] = [];
    const finished: unknown[] = [];
    const result = { message: { content: "ok" } };
    await serveDrafts(
      {
        async claimDraft() {
          claims++;
          return queued;
        },
        async activeDraft(id) {
          active.push(id);
        },
        async finishDraft(id, output) {
          finished.push({ id, output });
          stop.abort();
        },
      },
      async (request, _signal, ask) => {
        inferred.push({ request, ask });
        return result;
      },
      stop.signal,
      1,
    );
    assert.equal(claims, 1);
    assert.deepEqual(active, [queued.job_id]);
    assert.deepEqual(inferred, [
      { request: queued.request, ask: queued === astraJob },
    ]);
    assert.deepEqual(finished, [{ id: queued.job_id, output: result }]);
  }
});

test("revoking an in-flight job aborts the actual runner and discards its response", async () => {
  const stop = new AbortController();
  let confirms = 0;
  let posted = false;
  await serveDrafts(
    {
      async claimDraft() {
        return job;
      },
      async activeDraft() {
        if (++confirms > 1) throw new FoundryError("internal", 410, "gone");
      },
      async finishDraft() {
        posted = true;
      },
    },
    async (_req, signal) => {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      stop.abort();
      return { message: { content: "obsolete" } };
    },
    stop.signal,
    1,
    5,
  );
  assert.equal(confirms, 2);
  assert.equal(posted, false);
});

test("a draft refuses any stronger thread, personal instructions or callable MCP inventory", () => {
  const thread = {
    thread: { id: "test" },
    modelProvider: "openai",
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    sandbox: { type: "readOnly", networkAccess: false },
    instructionSources: [],
  };
  assert.ok(isolatedThread(thread));
  for (const overrides of [
    { modelProvider: "proxy" },
    { sandbox: { type: "readOnly", networkAccess: true } },
    { sandbox: { type: "readOnly" } },
    { approvalPolicy: "never" },
    { instructionSources: ["AGENTS.md"] },
    { instructionSources: undefined },
  ])
    assert.equal(isolatedThread({ ...thread, ...overrides }), false);
  const servers = { personal: { enabled: false } };
  const m = {
    name: "personal",
    runtimeStatus: "disabled",
    tools: {},
    resources: [],
    resourceTemplates: [],
  };
  assert.ok(isolatedInventory(servers, { data: [m], nextCursor: null }));
  for (const overrides of [
    { name: "undeclared" },
    { runtimeStatus: "notStarted" },
    { runtimeStatus: "connected" },
    { tools: { lookup: {} } },
    { resources: [{}] },
    { resourceTemplates: [{}] },
  ])
    assert.equal(
      isolatedInventory(servers, { data: [{ ...m, ...overrides }] }),
      false,
    );
  assert.equal(
    isolatedInventory(servers, { data: [], nextCursor: "more" }),
    false,
  );
});

test("a pinned draft requires an exact model readback before any turn starts", async () => {
  const astra = "gpt-6.2-astra";
  const calls: { method: string; params: any }[] = [];
  const thread = {
    thread: { id: "test" },
    modelProvider: "openai",
    model: astra as string | undefined,
    approvalPolicy: "untrusted",
    approvalsReviewer: "user",
    sandbox: { type: "readOnly", networkAccess: false },
    instructionSources: [],
  };
  const server = {
    async request<T>(method: string, params: unknown) {
      calls.push({ method, params });
      return thread as T;
    },
  };
  const open = (model?: string) =>
    openDraftThread(server, "/tmp/test", "fixed instructions", model);
  assert.deepEqual(await open(astra), { id: "test", model: astra });
  assert.equal(calls[0]?.params.model, astra);
  thread.model = "other-model";
  assert.equal(await open(astra), undefined);
  thread.model = undefined;
  assert.equal(await open(astra), undefined);
  assert.deepEqual(await open(), { id: "test", model: undefined });
  assert.ok(!Object.hasOwn(calls[3]?.params, "model"));
  assert.equal(await open(""), undefined);
  assert.deepEqual(
    calls.map((call) => call.method),
    Array(4).fill("thread/start"),
  );
});

test("an accepted draft uses the current turn's model and usage, including late usage", async () => {
  const { readDraftTurn } = await import("../src/draft-codex.ts");
  const { EventEmitter } = await import("node:events");
  for (const { late, model, rejected } of [
    { late: false },
    { late: true },
    { model: "other-model" },
    { model: "gpt-6.2-astra", rejected: true },
  ]) {
    const events = new EventEmitter();
    const notify = (method: string, params: unknown) =>
      events.emit("event", { method, params });
    const usage = (
      threadId: string,
      turnId: string,
      inputTokens: number,
      outputTokens: number,
    ) =>
      notify("thread/tokenUsage/updated", {
        threadId,
        turnId,
        tokenUsage: { total: { inputTokens, outputTokens } },
      });
    const server = {
      on(fn: (m: { method?: string; params?: any }) => void) {
        events.on("event", fn);
        return () => events.off("event", fn);
      },
      async request<T>() {
        notify("model/rerouted", {
          threadId: "thread",
          turnId: "turn",
          toModel: "other-model",
        });
        notify("item/completed", {
          threadId: "thread",
          turnId: "turn",
          item: { type: "agentMessage", text: "result" },
        });
        usage("other", "turn", 999, 999);
        usage("thread", "other", 999, 999);
        if (!late) usage("thread", "turn", 432, 57);
        notify("turn/completed", {
          threadId: "thread",
          turn: { id: "turn", status: "completed" },
        });
        if (late) setTimeout(() => usage("thread", "turn", 432, 57), 5);
        return { turn: { id: "turn" } } as T;
      },
      async close() {},
    };
    const result = await readDraftTurn(server, "thread", { model }, 100);
    if (rejected) assert.equal(result, undefined);
    else
      assert.deepEqual(result, {
        text: "result",
        usage: { prompt_tokens: 432, completion_tokens: 57 },
      });
  }
});

test("missing usage cannot masquerade as a counted completion", async () => {
  const { readDraftTurn } = await import("../src/draft-codex.ts");
  let send: (v: any) => void = () => {};
  const server = {
    on(fn: (v: any) => void) {
      send = fn;
      return () => {};
    },
    async request<T>() {
      send({
        method: "item/completed",
        params: {
          threadId: "t",
          turnId: "v",
          item: { type: "agentMessage", text: "synthetic" },
        },
      });
      send({
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "t",
          turnId: "v",
          tokenUsage: { total: { inputTokens: 0, outputTokens: 0 } },
        },
      });
      send({
        method: "turn/completed",
        params: { threadId: "t", turn: { id: "v", status: "completed" } },
      });
      return { turn: { id: "v" } } as T;
    },
    async close() {},
  };
  assert.equal(await readDraftTurn(server, "t", {}, 5), undefined);
});
