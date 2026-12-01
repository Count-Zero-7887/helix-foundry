import fs, { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";

const rename = fs.renameSync;
const unlink = fs.unlinkSync;
const stop = process.env.BEE_TEST_INTERRUPT;
function cutPower() {
  appendFileSync(process.env.BEE_TEST_MARKER, stop);
  process.kill(process.pid, "SIGKILL");
}
fs.renameSync = (from, to) => {
  const exportFile = /\.bee-.*\.tmp$/.test(from) && /\.md$/.test(to);
  if (exportFile && stop === "before") cutPower();
  rename(from, to);
  if (exportFile && stop === "after") cutPower();
};
fs.unlinkSync = (path) => {
  unlink(path);
  if (stop === "remove" && /\.md$/.test(path)) cutPower();
};
syncBuiltinESMExports();
