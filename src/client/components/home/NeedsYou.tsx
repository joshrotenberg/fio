import { AlertTriangle, CircleDot } from "lucide-react";
import { type ReactNode, useState } from "react";
import { proposalGuidance } from "../../../shared/proposals.ts";
import type { ItemContext } from "../../../shared/schema.ts";
import { type ActionView, AuthError, api, type JobsView, type WatchView } from "../../lib/api.ts";
import { jobContext, proposalContext } from "../../lib/discussion.ts";
import { errorMessage, writeKey } from "../../lib/failures.ts";
import { DependencyUpdates, dependencyGroups } from "../DependencyUpdates.tsx";
import { relativeTime } from "../Panels.tsx";
import { ProposalDetails } from "../ProposalDetails.tsx";
import { RefLink } from "../Refs.tsx";
import { ReleaseDetails } from "../ReleaseDetails.tsx";
import { AttentionRow } from "./AttentionRow.tsx";
import {
  failedJobs,
  failedWrites,
  jobFailureLine,
  times,
  writeFailureLine,
  writeNoun,
} from "./failures.ts";
import { type Filter, type Kind, sortRows } from "./filters.tsx";
import { Button, Item, Muted, Section } from "./ui.tsx";
import { type History, WriteCard, withHistory } from "./WriteCard.tsx";

const ACTION_VERB: Record<string, string> = {
  implement_issue: "Implement",
  check_release: "Check release",
  regenerate_release: "Regenerate release",
  review_pr: "Review",
  address_review: "Address the review on",
  fix_checks: "Fix checks on",
  resolve_conflicts: "Resolve conflicts on",
  check_pr: "Check",
  ready_pr: "Mark ready",
  merge_pr: "Merge",
};

type NeedKind = Exclude<Kind, "all" | "flight" | "lately" | "releases">;

/** One row waiting on the person, before rows about the same target share a card. */
type Need = {
  key: string;
  /** Rows about the same repo and number share one card. */
  target: string;
  repo: string;
  at: number;
  kind: NeedKind;
  /** Lower leads: a proposal, then a waiting write, a question, a failed write, a failed job. */
  rank: number;
  /** This row as one line under another row's card, when it is a failure. */
  history?: History;
  /** A note from a job with nothing to choose; these collect in their own group. */
  note?: boolean;
  render: (history: History[], ui: NeedUi) => ReactNode;
};

const OLD = 12 * 3600_000;

/** What a card needs from Needs you to act: the busy row, request errors, and callbacks. */
type NeedUi = {
  busy: string | null;
  errors: Record<string, string>;
  run: (key: string, f: () => Promise<unknown>) => Promise<void>;
  onChange: () => void;
  onDiscuss: (context: ItemContext) => void;
};

/** A card in Needs you: the rows about one target, led by the thing to decide. */
type NeedCard = {
  key: string;
  repo: string;
  at: number;
  kinds: Set<NeedKind>;
  note: boolean;
  render: (ui: NeedUi) => ReactNode;
};

/** Every row waiting on the person, before rows about the same target share a card. */
export function buildNeeds(
  jobs: JobsView | null,
  watch: WatchView | null,
  actions: ActionView[],
): Need[] {
  const target = (repo: string, n: unknown, fallback: string) =>
    n === undefined || n === null || n === "" ? fallback : `${repo}#${String(n)}`;
  const all: Need[] = [];
  const groups = dependencyGroups(watch?.work ?? []);
  const grouped = new Set(groups.flatMap((g) => g.work.map((w) => w.id)));
  for (const group of groups)
    all.push({
      key: group.key,
      target: group.key,
      repo: group.repo,
      at: Math.max(...group.work.map((w) => w.updated_at)),
      kind: "proposals",
      rank: 0,
      render: (_history, ui) => (
        <DependencyUpdates
          group={group}
          busy={ui.busy === group.key}
          error={ui.errors[group.key]}
          onMerge={(id) => void ui.run(group.key, () => api.work(id, "approve"))}
          onMergeAll={() =>
            void ui.run(group.key, () => api.mergeDependencies(group.ready.map((w) => w.id)))
          }
        />
      ),
    });
  for (const w of (watch?.work ?? []).filter(
    (x) => x.status === "proposed" && !grouped.has(x.id),
  )) {
    all.push({
      key: w.id,
      target: target(w.repo, w.number, w.id),
      repo: w.repo,
      at: w.updated_at,
      kind: "proposals",
      rank: 0,
      render: (history, ui) => (
        <Item
          repo={w.repo}
          tags={w.tags}
          onDiscuss={() => ui.onDiscuss(withHistory(proposalContext(w), history))}
          icon={<CircleDot size={14} className="text-accent" />}
          title={
            <>
              <span className="font-semibold">{ACTION_VERB[w.action] ?? w.action}</span>{" "}
              <RefLink repo={w.repo} number={w.number}>
                #{w.number}
              </RefLink>{" "}
              <span className="text-ink/80">{w.title}</span>
            </>
          }
          detail={`${w.context?.waiting ?? proposalGuidance(w.action, w.rule, w.reason).waiting}${w.error ? `; last attempt: ${errorMessage(w.error)}` : ""}`}
          history={history.map((h) => h.line)}
        >
          <ProposalDetails work={w} />
          {w.release && (
            <ReleaseDetails release={w.release} repo={w.repo} check={w.release_check} />
          )}
          {ui.errors[w.id] && (
            <p role="alert" className="basis-full text-xs text-bad">
              Request failed: {ui.errors[w.id]}
            </p>
          )}
          <Button
            primary={w.context?.recommendation?.choice === "approve"}
            disabled={
              ui.busy === w.id || Boolean(w.action === "merge_pr" && w.release?.pending.length)
            }
            onClick={() => void ui.run(w.id, () => api.work(w.id, "approve"))}
          >
            {w.dependency && w.action === "merge_pr" ? "Merge" : "Approve"}
          </Button>
          <Button
            disabled={ui.busy === w.id}
            end
            onClick={() => void ui.run(w.id, () => api.work(w.id, "dismiss"))}
          >
            Dismiss
          </Button>
        </Item>
      ),
    });
  }
  for (const a of actions.filter((x) => x.status === "proposed")) {
    const repo = String(a.input.repo ?? "fio");
    all.push({
      key: a.id,
      target: target(repo, a.input.number, a.id),
      repo,
      at: a.created_at,
      kind: "writes",
      rank: 1,
      render: (history, ui) => (
        <WriteCard
          action={a}
          busy={ui.busy === a.id}
          error={ui.errors[a.id]}
          run={ui.run}
          onDiscuss={ui.onDiscuss}
          history={history}
        />
      ),
    });
  }
  // Unanswered questions are loaded apart from the bounded job history so none age out of view.
  const seenJobs = new Set((jobs?.jobs ?? []).map((j) => j.id));
  const withOpen = [
    ...(jobs?.jobs ?? []),
    ...(jobs?.open_attention ?? []).filter((j) => !seenJobs.has(j.id)),
  ];
  for (const j of withOpen) {
    for (const item of (j.result?.attention ?? []).filter((x) => x.answer === null)) {
      const key = `${j.id}-${item.id}`;
      all.push({
        key,
        target: key,
        repo: j.project,
        at: j.finished_at ?? j.created_at,
        kind: "questions",
        rank: 2,
        note: item.kind === "discuss" && item.options.length === 0,
        render: (_history, ui) => (
          <AttentionRow job={j} item={item} onChange={ui.onChange} onDiscuss={ui.onDiscuss} />
        ),
      });
    }
  }
  for (const g of failedWrites(actions)) {
    const a = g.latest;
    const repo = String(a.input.repo ?? "fio");
    all.push({
      key: a.id,
      target: target(repo, a.input.number, writeKey(a.kind, a.input)),
      repo,
      at: a.resolved_at ?? a.created_at,
      kind: "failures",
      rank: 3,
      history: {
        line: writeFailureLine(g),
        context: `${a.summary}: ${writeNoun(a.kind)} failed${times(g.count)} ${relativeTime(a.resolved_at ?? a.created_at)}.\n${a.error ?? ""}`,
      },
      render: (history, ui) => (
        <WriteCard
          action={a}
          busy={ui.busy === a.id}
          error={ui.errors[a.id]}
          run={ui.run}
          onDiscuss={ui.onDiscuss}
          failures={g.count}
          failedIds={g.all.map((x) => x.id)}
          history={history}
        />
      ),
    });
  }
  for (const g of failedJobs(jobs)) {
    const j = g.latest;
    all.push({
      key: j.id,
      target: target(j.project, j.input.number, j.id),
      repo: j.project,
      at: j.finished_at ?? j.created_at,
      kind: "failures",
      rank: 4,
      history: {
        line: jobFailureLine(g),
        context: `${jobFailureLine(g)}\nJob ${j.id}. Full error:\n${j.error ?? ""}`,
      },
      render: (history, ui) => (
        <Item
          repo={j.project}
          tags={j.tags}
          onDiscuss={() => ui.onDiscuss(withHistory(jobContext(j), history))}
          icon={<AlertTriangle size={14} className="text-bad" />}
          title={
            <span className="font-semibold">
              {j.kind} failed{g.count > 1 ? ` ${g.count} times` : ""}
            </span>
          }
          detail={`${errorMessage(j.error)} (${j.id.slice(0, 8)}, ${g.count > 1 ? "last " : ""}${relativeTime(j.finished_at ?? j.created_at)})`}
          history={history.map((h) => h.line)}
        />
      ),
    });
  }
  return all;
}

/**
 * Rows about the same issue or PR as one card, led by the thing to decide (lowest rank), with
 * the others' failures as lines under it.
 */
export function needCards(needs: Need[]): NeedCard[] {
  const byTarget = new Map<string, Need[]>();
  for (const n of needs) byTarget.set(n.target, [...(byTarget.get(n.target) ?? []), n]);
  return [...byTarget.values()].map((rows) => {
    const [lead, ...rest] = [...rows].sort((a, b) => a.rank - b.rank || b.at - a.at) as [
      Need,
      ...Need[],
    ];
    const history = rest.flatMap((r) => (r.history ? [r.history] : []));
    return {
      key: lead.key,
      repo: lead.repo,
      at: Math.max(...rows.map((r) => r.at)),
      kinds: new Set(rows.map((r) => r.kind)),
      note: Boolean(lead.note) && rows.length === 1,
      render: (ui) => lead.render(history, ui),
    };
  });
}

/** How many cards each kind filter would show, within the repo filter. */
export function needCounts(cards: NeedCard[], repo: string): Partial<Record<Kind, number>> {
  const out: Partial<Record<Kind, number>> = {};
  for (const c of cards) {
    if (repo !== "all" && c.repo !== repo) continue;
    for (const k of c.kinds) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/**
 * Everything waiting on the person, answerable in place, filtered and sorted. Rows about the
 * same issue or PR share one card led by the thing to decide, with failures as lines under it.
 * Notes from jobs and anything older than twelve hours fold away under the current items.
 */
export function NeedsYou({
  cards,
  filter,
  onChange,
  onDiscuss,
}: {
  cards: NeedCard[];
  filter: Filter;
  onChange: () => void;
  onDiscuss: (context: ItemContext) => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const run = async (key: string, f: () => Promise<unknown>) => {
    setBusy(key);
    setErrors(({ [key]: _, ...rest }) => rest);
    try {
      await f();
      onChange();
    } catch (e) {
      if (e instanceof AuthError) throw e;
      setErrors((x) => ({ ...x, [key]: e instanceof Error ? e.message : String(e) }));
    } finally {
      setBusy(null);
    }
  };
  const ui: NeedUi = { busy, errors, run, onChange, onDiscuss };
  const visible = sortRows(
    cards.filter(
      (c) =>
        (filter.repo === "all" || c.repo === filter.repo) &&
        (filter.kind === "all" || c.kinds.has(filter.kind as NeedKind)),
    ),
    filter.sort,
  );
  if (["flight", "lately", "releases"].includes(filter.kind)) return null;
  const notes = visible.filter((c) => c.note);
  const older = visible.filter((c) => !c.note && c.at < Date.now() - OLD);
  const current = visible.filter((c) => !c.note && c.at >= Date.now() - OLD);
  const list = (cs: NeedCard[]) => cs.map((c) => <div key={c.key}>{c.render(ui)}</div>);
  return (
    <Section title="Needs you" count={visible.length}>
      {visible.length === 0 && (
        <Muted>
          {cards.length ? "Nothing matches the filter." : "Nothing. fio is handling it."}
        </Muted>
      )}
      {list(current)}
      {notes.length > 0 && (
        <Folder label={`notes from jobs (${notes.length})`}>{list(notes)}</Folder>
      )}
      {older.length > 0 && (
        <Folder label={`older than 12 hours (${older.length})`}>{list(older)}</Folder>
      )}
    </Section>
  );
}

/** A group under Needs you that starts closed. */
function Folder({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="self-start text-xs text-muted hover:text-ink"
      >
        {open ? "Hide" : "Show"} {label}
      </button>
      {open && children}
    </div>
  );
}
