import { req } from "./http.ts";

/** A write the capo proposed or performed (pending actions), as the server returns it. */
export type ActionView = {
  tags?: string[];
  id: string;
  kind: string;
  summary: string;
  input: Record<string, unknown>;
  status: string;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: number;
  resolved_at: number | null;
};

/** Writes the capo proposed. */
export const actionsApi = {
  actions: () =>
    req<{
      actions: ActionView[];
      open: ActionView[];
    }>("/api/actions"),
  action: (id: string, what: "confirm" | "dismiss" | "retry") =>
    req<{
      id: string;
      status: string;
      result: Record<string, unknown> | null;
      error: string | null;
    }>(`/api/actions/${id}/${what}`, { method: "POST" }),
};
