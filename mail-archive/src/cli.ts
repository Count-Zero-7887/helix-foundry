#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Client } from "pg";
import { loadConfig } from "./config.ts";
import { migrate } from "./database.ts";
import { Gateway } from "./gateway.ts";
import { checkArchive, runArchive } from "./archive.ts";
import {
  ArchiveFailure,
  archiveFailure,
  during,
  type FailureCode,
} from "./diagnostic.ts";

async function secret(path: string) {
  return (await during("settings", () => readFile(path, "utf8"))).trim();
}
export async function main(
  args: string[],
  reportFailure?: (code: FailureCode) => void,
) {
  const [command, flag, file] = args;
  if (
    args.length !== 3 ||
    flag !== "--config" ||
    !file ||
    !["run", "check", "migrate"].includes(command ?? "")
  )
    throw new ArchiveFailure("usage", "invalid invocation");
  const cfg = await during("settings", () => loadConfig(file));
  if (!cfg.enabled) return { outcome: "off" };
  const connectionString = await secret(cfg.archive_dsn_file);
  let disconnected = false;
  const db = await during("database", async () => {
    const client = new Client({ connectionString });
    // pg can emit a connection error while the archiver is waiting on a gateway.
    client.on("error", () => {
      disconnected = true;
    });
    await client.connect();
    return client;
  });
  try {
    if (command === "migrate") {
      await during("database", () => migrate(db));
      return { outcome: "complete" };
    }
    const gateway = await during(
      "settings",
      async () =>
        new Gateway(
          await secret(cfg.read_gateway_file),
          await secret(cfg.file_gateway_file),
        ),
    );
    if (command === "check") return await checkArchive(gateway, cfg, db);
    return await runArchive(db, gateway, cfg, reportFailure);
  } finally {
    await during("database", async () => {
      await db.end();
      if (disconnected) throw new ArchiveFailure("database");
    });
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  let failure: FailureCode = "archive";
  main(process.argv.slice(2), (code) => {
    failure = code;
  })
    .then((result) => {
      console.log(JSON.stringify(result));
      if (result.outcome === "failed") {
        console.error("mail-archive failed:", failure);
        process.exitCode = 1;
      }
    })
    .catch((error: unknown) => {
      console.error(
        "mail-archive failed:",
        archiveFailure(error, "archive").diagnostic,
      );
      process.exitCode = 1;
    });
}
