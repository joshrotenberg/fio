import type {
  ResearchDocument,
  ResearchMode,
  ResearchRevision,
  ResearchStatus,
} from "../../../shared/research.ts";
import { json, req } from "./http.ts";

/** A research document with every revision and the job working on it, if any. */
export type ResearchView = Omit<ResearchDocument, "revisions"> & {
  revisions: ResearchRevision[];
  job: { id: string; status: string; mode: string | null } | null;
};

/** Research documents and follow-ups. */
export const researchApi = {
  research: (o: { q?: string; status?: ResearchStatus; project?: string } = {}) =>
    req<{ research: ResearchDocument[] }>(
      `/api/research?limit=50${o.q ? `&q=${encodeURIComponent(o.q)}` : ""}${o.status ? `&status=${o.status}` : ""}${o.project ? `&project=${encodeURIComponent(o.project)}` : ""}`,
    ),
  researchDocument: (name: string) =>
    req<ResearchView>(`/api/research/${encodeURIComponent(name)}`),
  researchFollowUp: (name: string, o: { follow_up: string; mode: ResearchMode; repo?: string }) =>
    req<{ job: string; kind: string; status: string }>(
      `/api/research/${encodeURIComponent(name)}/follow-up`,
      json("POST", o),
    ),
};
