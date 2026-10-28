import type { TagView } from "../../../shared/tags.ts";
import { req } from "./http.ts";

export type RecordHit = {
  id: string;
  kind: string;
  project: string;
  title: string;
  text: string;
  tags: string[];
  updated_at: number;
  snippet: string;
};

/** The records index and tags. */
export const recordsApi = {
  tags: (tags: string[] = [], expand = 0) =>
    req<TagView>(`/api/tags?tags=${encodeURIComponent(JSON.stringify(tags))}&expand=${expand}`),
  records: (q = "", kind?: string) =>
    req<{ records: RecordHit[]; total: number }>(
      `/api/records?limit=20${q ? `&q=${encodeURIComponent(q)}` : ""}${kind ? `&kind=${kind}` : ""}`,
    ),
};
