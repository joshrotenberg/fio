import type { Outputs } from "../../../shared/outputs.ts";
import type { Status } from "../../../shared/schema.ts";
import { json, req } from "./http.ts";

/** Signing in, the status line, and output files. */
export const statusApi = {
  login: async (key: string) => (await fetch("/api/login", json("POST", { key }))).ok,
  status: (refresh = false) => req<Status>(`/api/status${refresh ? "?refresh=1" : ""}`),
  outputs: () => req<Outputs>("/api/outputs"),
};
