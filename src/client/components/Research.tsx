import { Archive, Check, CircleDot, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ResearchDocument, ResearchMode, ResearchStatus } from "../../shared/research.ts";
import { AuthError, api, type JobsView, type ResearchView } from "../lib/api.ts";
import { Button, Muted, RepoTag, Section } from "./home/ui.tsx";
import { relativeTime } from "./Panels.tsx";
import { RefMarkdown, Refs } from "./Refs.tsx";

/**
 * Research documents (docs/research.md): open questions first, then recent answers, searchable
 * over the question and the current text. A document opens to its current revision, its links,
 * and its revisions, with a box for a follow-up that becomes the next revision.
 */
export function Research({
  jobs,
  repos,
  project,
}: {
  jobs: JobsView | null;
  /** Repos a read follow-up can run in. */
  repos: string[];
  /** The repo filter, applied by the server before its limit; every project when absent. */
  project?: string;
}) {
  const [q, setQ] = useState("");
  const [docs, setDocs] = useState<ResearchDocument[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  // Each load takes a generation; a response from an older one (a search since edited) is dropped.
  const generation = useRef(0);
  const load = useCallback(() => {
    const mine = ++generation.current;
    return api
      .research({ q: q.trim() || undefined, project })
      .then((r) => {
        if (mine !== generation.current) return;
        setDocs(r.research);
        setError(null);
      })
      .catch((e) => {
        if (e instanceof AuthError) throw e;
        if (mine !== generation.current) return;
        setError(e instanceof Error ? e.message : String(e));
      });
  }, [q, project]);
  useEffect(() => {
    const t = setTimeout(() => void load(), q ? 250 : 0);
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      clearTimeout(t);
      clearInterval(timer);
    };
  }, [load, q]);
  const working = new Map(
    (jobs?.jobs ?? [])
      .filter((j) => (j.status === "queued" || j.status === "running") && j.input.research)
      .map((j) => [String(j.input.research), j.status]),
  );
  // Superseded documents only come up in a search.
  const rows = (docs ?? []).filter((d) => q.trim() !== "" || d.status !== "superseded");
  const counts = (["open", "answered", "superseded"] as const)
    .map((status) => [status, rows.filter((d) => d.status === status).length] as const)
    .filter(([status, n]) => n > 0 || status !== "superseded")
    .map(([status, n]) => `${n} ${status}`)
    .join(", ");
  return (
    <Section title="Research" count={rows.length}>
      <label className="flex items-center gap-2 rounded-lg border border-line bg-paper px-2 py-1 text-sm">
        <Search size={14} className="shrink-0 text-muted" />
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search research"
          aria-label="Search research"
          className="min-w-0 flex-1 bg-transparent outline-none"
        />
      </label>
      {error && <p className="text-sm text-bad">Research did not load: {error}</p>}
      {!docs && !error && <Muted>Loading research</Muted>}
      {docs && rows.length === 0 && (
        <Muted>{q.trim() ? "No research matches." : "No research yet."}</Muted>
      )}
      {rows.length > 0 && <p className="text-xs text-muted">{counts}</p>}
      {rows.map((d) => (
        <div key={d.name} className="flex flex-col rounded-xl border border-line bg-card px-3 py-2">
          <button
            type="button"
            aria-expanded={open === d.name}
            onClick={() => setOpen(open === d.name ? null : d.name)}
            className="flex items-start gap-2 text-left text-[15px] md:text-sm"
          >
            <span className="mt-0.5 shrink-0">
              <StatusIcon status={d.status} />
            </span>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {d.project && <RepoTag repo={d.project} className="mr-1.5" />}
              {d.question || d.name}
              <span className="block text-[13px] text-muted md:text-xs">
                {d.status}, {d.revisions} {d.revisions === 1 ? "revision" : "revisions"}
                {working.has(d.name) ? `, job ${working.get(d.name)}` : ""}, updated{" "}
                {relativeTime(d.updated_at)}
              </span>
            </span>
          </button>
          {open === d.name && (
            <ResearchDocumentView name={d.name} repos={repos} onChange={() => void load()} />
          )}
        </div>
      ))}
    </Section>
  );
}

function StatusIcon({ status }: { status: ResearchStatus }) {
  if (status === "open") return <CircleDot size={14} className="text-wait" aria-label="open" />;
  if (status === "answered") return <Check size={14} className="text-ok" aria-label="answered" />;
  return <Archive size={14} className="text-muted" aria-label="superseded" />;
}

/** One document: a revision's text, the links, the revision list, and the follow-up box. */
export function ResearchDocumentView({
  name,
  repos,
  onChange,
}: {
  name: string;
  repos: string[];
  onChange: () => void;
}) {
  const [doc, setDoc] = useState<ResearchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shownRevision, setShownRevision] = useState<number | null>(null);
  const load = useCallback(
    () =>
      api
        .researchDocument(name)
        .then((d) => {
          setDoc(d);
          setError(null);
        })
        .catch((e) => {
          if (e instanceof AuthError) throw e;
          setError(e instanceof Error ? e.message : String(e));
        }),
    [name],
  );
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);
  if (error && !doc) return <p className="pt-2 text-sm text-bad">{error}</p>;
  if (!doc) return <Muted>Loading</Muted>;
  const latest = doc.revisions.at(-1);
  const revision = doc.revisions.find((v) => v.n === shownRevision) ?? latest;
  const repo = doc.project.includes("/") ? doc.project : undefined;
  return (
    <div className="mt-2 flex flex-col gap-2 border-t border-line pt-2 text-sm">
      {doc.superseded_by && (
        <p className="text-muted">
          Superseded by <span className="font-medium">{doc.superseded_by}</span>
        </p>
      )}
      {doc.links.length > 0 && (
        <p className="text-xs text-muted">
          Links: <Refs text={doc.links.join(", ")} repo={repo} />
        </p>
      )}
      {revision ? (
        <>
          <p className="text-xs text-muted">
            Revision {revision.n} of {doc.revisions.length}, {relativeTime(revision.created_at)}
            {revision.job_id ? `, job ${revision.job_id.slice(0, 8)}` : ", written in the chat"}
          </p>
          <div className="prose-chat min-w-0 [overflow-wrap:anywhere]">
            <RefMarkdown>{revision.text}</RefMarkdown>
          </div>
        </>
      ) : (
        <Muted>No revision yet.</Muted>
      )}
      {doc.revisions.length > 1 && (
        <ol className="flex flex-col gap-1 text-xs" aria-label="Revisions">
          {doc.revisions
            .slice()
            .reverse()
            .map((v) => (
              <li key={v.n}>
                <button
                  type="button"
                  aria-current={v.n === revision?.n}
                  onClick={() => setShownRevision(v.n === latest?.n ? null : v.n)}
                  className={`w-full truncate text-left hover:underline ${v.n === revision?.n ? "font-medium" : "text-muted"}`}
                >
                  {v.n}. {relativeTime(v.created_at)}: {v.prompt}
                </button>
              </li>
            ))}
        </ol>
      )}
      <FollowUp
        name={name}
        job={doc.job}
        repos={repos}
        defaultRepo={repo && repos.includes(repo) ? repo : repos[0]}
        onStarted={() => {
          void load();
          onChange();
        }}
      />
    </div>
  );
}

const MODES: [ResearchMode, string][] = [
  ["write-up", "Write-up"],
  ["read", "Read a repo"],
];

/**
 * A follow-up on the document, or its question run again when the box is empty. A write-up or
 * a read within the default budget starts at once; a prototype or a bigger budget is asked for
 * in the chat, where it becomes a card to confirm.
 */
function FollowUp({
  name,
  job,
  repos,
  defaultRepo,
  onStarted,
}: {
  name: string;
  job: ResearchView["job"];
  repos: string[];
  defaultRepo: string | undefined;
  onStarted: () => void;
}) {
  const [text, setText] = useState("");
  const [mode, setMode] = useState<ResearchMode>("write-up");
  const [repo, setRepo] = useState(defaultRepo ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (job)
    return (
      <p className="text-xs text-muted">
        A {job.mode ?? "research"} job is {job.status} on this document ({job.id.slice(0, 8)}).
      </p>
    );
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.researchFollowUp(name, {
        follow_up: text,
        mode,
        ...(mode === "read" ? { repo } : {}),
      });
      setText("");
      onStarted();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        maxLength={4000}
        placeholder="Follow-up question, or leave empty to run the question again"
        aria-label="Follow-up"
        className="w-full rounded-lg border border-line bg-paper px-2 py-1 text-sm outline-none"
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <select
          value={mode}
          onChange={(e) => setMode(e.target.value as ResearchMode)}
          aria-label="Mode"
          className="rounded-full border border-line bg-paper px-2 py-1 text-xs pointer-coarse:min-h-9"
        >
          {MODES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {mode === "read" && (
          <select
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
            aria-label="Repo"
            className="rounded-full border border-line bg-paper px-2 py-1 text-xs pointer-coarse:min-h-9"
          >
            {repos.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        )}
        <Button primary onClick={() => void start()} disabled={busy || (mode === "read" && !repo)}>
          {text.trim() ? "Follow up" : "Run again"}
        </Button>
      </div>
      <p className="text-xs text-muted">
        A prototype or a bigger budget is asked for in the chat and confirmed there.
      </p>
      {error && <p className="text-xs text-bad">{error}</p>}
    </div>
  );
}
