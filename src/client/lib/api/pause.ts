import type { PauseInfo } from "../../../shared/schema.ts";
import { req } from "./http.ts";

/** The global pause. */
export const pauseApi = {
  pause: (o: { hours?: number; reason?: string } = {}) =>
    req<PauseInfo>("/api/pause", {
      method: "POST",
      body: JSON.stringify({ ...o, by: "dashboard" }),
    }),
  resume: () =>
    req<PauseInfo>("/api/resume", { method: "POST", body: JSON.stringify({ by: "dashboard" }) }),
};
