#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import process from "node:process";
import { setTimeout } from "node:timers/promises";

const args = process.argv.slice(2);
const data = JSON.parse(readFileSync(process.env.BEE_FIXTURE, "utf8"));
appendFileSync(process.env.BEE_CALLS, JSON.stringify(args) + "\n");
const out = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const [command, operation, id] = args;

if (data.delay && command === "conversations") await setTimeout(data.delay);
if (command === "version" && args.join(" ") === "version --json") {
  if (data.version === "invalid") process.stdout.write("bad version\n");
  else out({ name: "bee", version: data.version ?? "0.7.1" });
} else if (command === "status" && args.length === 1) {
  process.stdout.write("API: Example (https://bee.example.com)\n");
  if (data.proxy)
    process.stdout.write("Connected via proxy: https://proxy.example.com\n");
  if (data.signedOut) process.stdout.write("Not logged in.\n");
  else if (!data.unverified)
    process.stdout.write(
      `Token: distinctive-masked-token\nVerified as Distinctive Account (id ${data.account ?? 9147}).\n`,
    );
} else if (
  command === "conversations" &&
  operation === "list" &&
  id === "--limit" &&
  args[3] === "20" &&
  args[4] === "--json" &&
  (args.length === 5 || (args.length === 7 && args[5] === "--cursor"))
) {
  const cursor = args[6] ?? "first";
  if (data.listDelay?.[cursor]) await setTimeout(data.listDelay[cursor]);
  if (!Object.hasOwn(data.pages, cursor)) {
    process.stderr.write("distinctive side-channel text\n");
    process.exitCode = 17;
  } else out(data.pages[cursor]);
} else if (
  command === "conversations" &&
  operation === "get" &&
  /^[1-9]\d*$/.test(id) &&
  args.length === 4 &&
  args[3] === "--json"
) {
  if (!data.details[id]) {
    process.stderr.write("distinctive side-channel text\n");
    process.exitCode = 18;
  } else out(data.details[id]);
} else {
  process.stderr.write("unexpected Bee command\n");
  process.exitCode = 99;
}
