import { z } from "zod";
import { ResearchName } from "../../shared/research.ts";
import { RECORD_KINDS, type RecordStore } from "../records.ts";
import type { ResearchStore } from "../research.ts";

import { type Tool, tool } from "./shared.ts";

/** fio's own memory: notes and research it writes, and everything it has indexed. */
export function recordTools(records: RecordStore, research: ResearchStore): Tool[] {
  return [
    tool(
      "write_note",
      "Keep a note or a piece of research: it is indexed for search, shown in the Records panel, and written as a Markdown file downloadable from Outputs. Use it for decisions, findings, and anything the person asks to remember. No confirmation needed. With kind research, the title is the question: a new name (from `name`, or derived from the title) creates a research document, and an existing name adds a revision that replaces its current text. Write research as Markdown with the sections Answer, Evidence, Recommendation, Open questions, Sources, in that order, leaving out any with nothing to say.",
      z.object({
        title: z.string().trim().min(1).max(120),
        text: z.string().trim().min(1),
        kind: z.enum(["note", "research"]).default("note"),
        name: ResearchName.optional().describe(
          "Research only: the document's name, to add a revision to it or to choose the name of a new one.",
        ),
        project: z.string().default(""),
        tags: z.array(z.string()).default([]),
      }),
      async ({ title, text, kind, name, project, tags }) => {
        if (kind === "research") {
          const { document, revision } = research.write({
            name,
            question: title,
            project,
            text,
            prompt: title,
            tags,
          });
          return {
            name: document.name,
            revision,
            status: document.status,
            record_id: document.record_id,
            file: research.filePath(document.name),
          };
        }
        const r = records.add({ kind, title, text, project, tags });
        return { id: r.id, title: r.title, file: records.filePath(r) };
      },
    ),
    tool(
      "search_records",
      "Full-text search over notes, research, job reports, conversation messages, and summaries. Returns snippets; get_record for the full text.",
      z.object({
        query: z.string().min(1),
        kind: z.enum(RECORD_KINDS).optional(),
        project: z.string().optional(),
        limit: z.number().int().min(1).max(30).default(10),
      }),
      async ({ query, kind, project, limit }) =>
        records.search(query, { kind, project, limit }).map((h) => ({
          id: h.id,
          kind: h.kind,
          title: h.title,
          project: h.project,
          snippet: h.snippet,
          updated_at: new Date(h.updated_at).toISOString(),
        })),
    ),
    tool(
      "get_record",
      "One record in full, by id or id prefix.",
      z.object({ id: z.string() }),
      async ({ id }) => {
        const r = records.get(id);
        if (!r) throw new Error(`no record ${id}`);
        return r;
      },
    ),
    tool(
      "list_notes",
      "Recent notes and research, newest first.",
      z.object({
        project: z.string().optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      async ({ project, limit }) =>
        [
          ...records.list({ kind: "note", project, limit }),
          ...records.list({ kind: "research", project, limit }),
        ]
          .sort((a, b) => b.updated_at - a.updated_at)
          .slice(0, limit)
          .map((r) => ({
            id: r.id,
            kind: r.kind,
            title: r.title,
            project: r.project,
            tags: r.tags,
            updated_at: new Date(r.updated_at).toISOString(),
          })),
    ),
  ];
}
