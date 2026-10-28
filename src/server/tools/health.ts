import { z } from "zod";
import type { HealthCheck } from "../health.ts";

import { type Tool, tool } from "./shared.ts";

/** The checks `bb health` runs on the capo, as data. */
export function healthTools(checks: () => HealthCheck[]): Tool[] {
  return [
    tool(
      "health",
      "Whether fio is working: the capo, the watch loop's last tick, live workers, the queue, failures in the last hour, and what waits on the person. Each check is ok, warn, or fail.",
      z.object({}),
      async () => {
        const list = checks();
        return {
          level: list.some((c) => c.level === "fail")
            ? "fail"
            : list.some((c) => c.level === "warn")
              ? "warn"
              : "ok",
          checks: list,
        };
      },
    ),
  ];
}
