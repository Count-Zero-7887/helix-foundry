import assert from "node:assert/strict";
import { test } from "node:test";
import { unheld } from "../src/codex.ts";

const feature = "features.multi_agent_v2";
function failsLockedCheck(value: unknown) {
  return unheld({ features: { multi_agent_v2: value } }).includes(feature);
}

test("recognizes the explicit disabled switch returned by newer app-servers", () => {
  assert.equal(failsLockedCheck(false), false);
  assert.equal(failsLockedCheck({ enabled: false }), false);
});

test("continues to reject enabled, absent and unrecognized feature switches", () => {
  for (const value of [
    true,
    undefined,
    null,
    [],
    {},
    "false",
    { enabled: true },
    { enabled: 0 },
    { enabled: "false" },
    { active: false },
    { enabled: false, experimental_override: true },
  ]) {
    assert.equal(failsLockedCheck(value), true, JSON.stringify(value));
  }
});

test("the alternate shape only applies to multi_agent_v2", () => {
  const keys = unheld({
    features: {
      shell_tool: { enabled: false },
      multi_agent: true,
      multi_agent_v2: { enabled: false },
    },
  });
  assert.ok(keys.includes("features.shell_tool"));
  assert.ok(keys.includes("features.multi_agent"));
});
