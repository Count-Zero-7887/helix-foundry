// Opt in to spending a small amount of the current ChatGPT subscription.
// This probe uses a disposable thread and only the synthetic records below.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runDraft } from "../src/draft-codex.ts";

const codex = process.env.REAL_DRAFT_CODEX;
test(
  "signed-in Codex proposes a synthetic function and uses its returned evidence",
  { skip: !codex, timeout: 240_000 },
  async () => {
    const signal = AbortSignal.timeout(220_000);
    const model = "chatgpt-subscription";
    const messages = [
      {
        role: "user",
        content: "Look up LAB-42 using lookup_record and report its color.",
      },
    ];
    const first = await runDraft(
      codex!,
      process.env,
      {
        model,
        messages,
        tools: [
          {
            type: "function",
            function: {
              name: "lookup_record",
              parameters: {
                type: "object",
                properties: { id: { type: "string" } },
                required: ["id"],
                additionalProperties: false,
              },
            },
          },
        ],
        tool_choice: { type: "function", function: { name: "lookup_record" } },
      },
      signal,
    );
    assert.ok("message" in first, JSON.stringify(first));
    assert.ok((first.usage?.prompt_tokens ?? 0) > 0);
    assert.ok((first.usage?.completion_tokens ?? 0) > 0);
    const call = first.message.tool_calls?.[0];
    assert.equal(call?.function.name, "lookup_record");
    assert.deepEqual(JSON.parse(call!.function.arguments), { id: "LAB-42" });
    const second = await runDraft(
      codex!,
      process.env,
      {
        model,
        messages: [
          ...messages,
          { role: "assistant", ...first.message },
          {
            role: "tool",
            tool_call_id: call!.id,
            content: '{"color":"violet"}',
          },
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            schema: {
              type: "object",
              properties: { color: { type: "string" } },
              required: ["color"],
              additionalProperties: false,
            },
          },
        },
      },
      signal,
    );
    assert.ok("message" in second, JSON.stringify(second));
    assert.ok((second.usage?.prompt_tokens ?? 0) > 0);
    assert.ok((second.usage?.completion_tokens ?? 0) > 0);
    assert.deepEqual(JSON.parse(second.message.content!), { color: "violet" });
  },
);
