import { spawn } from "node:child_process";
import { join } from "node:path";
import { RESTART_CODE } from "./update.ts";

/**
 * Runs the worker and starts it again when it exits with RESTART_CODE after updating
 * itself, so the new process loads the new code. Any other exit ends the supervisor with the
 * same code. launchd (#47) can run this or the worker directly; with KeepAlive it restarts
 * either way.
 */
const main = join(import.meta.dirname, "main.ts");
let stopping = false;
let child: ReturnType<typeof spawn> | null = null;

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopping = true;
    child?.kill(sig);
  });
}

function start() {
  child = spawn(process.execPath, [...process.execArgv, main, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  child.on("exit", (code, signal) => {
    if (code === RESTART_CODE && !stopping) {
      console.error("[supervise] worker updated itself; starting it again");
      start();
      return;
    }
    process.exit(code ?? (signal ? 1 : 0));
  });
}

start();
