#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { loadConfig } from "./config.ts";
import { migrate } from "./database.ts";
import { Gateway } from "./gateway.ts";
import { checkArchive, runArchive } from "./archive.ts";

async function secret(path: string) {
  return (await readFile(path, "utf8")).trim();
}
export async function main(args: string[]) {
  const [command, flag, file] = args;
  if (
    args.length !== 3 ||
    flag !== "--config" ||
    !file ||
    !["run", "check", "migrate"].includes(command ?? "")
  )
    throw new Error("invalid invocation");
  const cfg = await loadConfig(file);
  if (!cfg.enabled) return { outcome: "off" };
  const db = new Client({
    connectionString: await secret(cfg.archive_dsn_file),
  });
  await db.connect();
  try {
    if (command === "migrate") {
      await migrate(db);
      return { outcome: "complete" };
    }
    const gateway = new Gateway(
      await secret(cfg.read_gateway_file),
      await secret(cfg.file_gateway_file),
    );
    if (command === "check") return await checkArchive(gateway, cfg, db);
    return await runArchive(db, gateway, cfg);
  } finally {
    await db.end();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2))
    .then((result) => {
      console.log(JSON.stringify(result));
      if (result.outcome === "failed") process.exitCode = 1;
    })
    .catch(() => {
      console.error("mail-archive failed");
      process.exitCode = 1;
    });
}
