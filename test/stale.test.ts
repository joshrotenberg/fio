import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ActionStore } from "../src/server/actions.ts";
import { JobStore } from "../src/server/jobs.ts";
import { refsIn, sweepStale } from "../src/server/stale.ts";
import { Watch } from "../src/server/watch.ts";
import { FakeGitHub } from "./fakes.ts";

/** A GitHub whose state lookups answer from a table of `owner/repo#N` to OPEN, CLOSED, MERGED. */
class StateGitHub extends FakeGitHub {
  states: Record<string, string>;
  queries = 0;
  constructor(states: Record<string, string>) {
    super();
    this.states = states;
  }
  override async graphql<T>(query: string): Promise<T> {
    if (!query.includes("issueOrPullRequest")) return super.graphql(query);
    this.queries++;
    const out: Record<string, unknown> = {};
    for (const m of query.matchAll(
      /(t\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ item: issueOrPullRequest\(number: (\d+)\)/g,
    )) {
      const state = this.states[`${m[2]}/${m[3]}#${m[4]}`];
      out[m[1] as string] = { item: state ? { state } : null };
    }
    return out as T;
  }
}

const setup = () => {
  const db = new DatabaseSync(":memory:");
  return { db, jobs: new JobStore(db), actions: new ActionStore(db) };
};

/** A finished job with one open question. */
function asked(jobs: JobStore, input: Record<string, unknown>, text: string) {
  const j = jobs.enqueue({ project: "josh/fio", kind: "shell", input, needs: {} });
  jobs.claim("mac", {
    place: "local",
    kinds: ["shell"],
    credentials: [],
    repos: ["josh/fio"],
    max_jobs: 2,
    running: 0,
    cpus: 8,
    free_mb: 4096,
    wait_ms: 0,
  });
  return jobs.finish(j.id, {
    result: {
      done: "ok",
      next: "",
      blockers: "",
      decisions: "",
      snippet: "",
      attention: [
        { id: "q1", kind: "question", text, options: [], recommended: null, answer: null },
      ],
      artifacts: { commits: [], prs: [], files: [] },
    },
  });
}

const answerOf = (jobs: JobStore, id: string) => jobs.get(id)?.result?.attention[0]?.answer;

describe("refsIn", () => {
  it("finds owner/repo#N references once each", () => {
    expect(refsIn("Approve josh/adrs#396, or josh/adrs#396 and a.b/c-d#2?")).toEqual([
      "josh/adrs#396",
      "a.b/c-d#2",
    ]);
  });
});

describe("sweepStale", () => {
  it("answers a question whose PR merged, and leaves one whose PR is open", async () => {
    const { jobs, actions } = setup();
    const merged = asked(jobs, { repo: "josh/fio", number: 1 }, "Approve and merge?");
    const open = asked(jobs, { repo: "josh/fio", number: 2 }, "Ship it?");
    const closed = asked(jobs, {}, "Close josh/adrs#396 too?");
    const unknown = asked(jobs, { repo: "josh/fio", number: 9 }, "Who knows?");
    const gh = new StateGitHub({
      "josh/fio#1": "MERGED",
      "josh/fio#2": "OPEN",
      "josh/adrs#396": "CLOSED",
    });
    const retired = await sweepStale({ github: gh, jobs, actions });
    expect(answerOf(jobs, merged.id)).toBe("(closed: merged)");
    expect(answerOf(jobs, open.id)).toBeNull();
    expect(answerOf(jobs, closed.id)).toBe("(closed)");
    expect(answerOf(jobs, unknown.id)).toBeNull();
    expect(retired.map((r) => r.target).sort()).toEqual(["josh/adrs#396", "josh/fio#1"]);
    expect(gh.queries).toBe(1);
    expect(
      jobs
        .openAttention()
        .map((j) => j.id)
        .sort(),
    ).toEqual([open.id, unknown.id].sort());
  });

  it.each(["MERGED", "CLOSED"])(
    "preserves an answer saved while the %s lookup is in flight",
    async (state) => {
      const { jobs, actions } = setup();
      const answered = asked(jobs, { repo: "josh/fio", number: 1 }, "Merge?");
      const unanswered = asked(jobs, { repo: "josh/fio", number: 2 }, "Ready?");
      const gh = new StateGitHub({ "josh/fio#1": state, "josh/fio#2": state });
      const lookup = gh.graphql.bind(gh);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      gh.graphql = async <T>(query: string): Promise<T> => {
        await pending;
        return lookup<T>(query);
      };
      const sweep = sweepStale({ github: gh, jobs, actions });
      jobs.answer(answered.id, "q1", "Keep my response");
      release();
      const retired = await sweep;
      expect(answerOf(jobs, answered.id)).toBe("Keep my response");
      const automatic = state === "MERGED" ? "(closed: merged)" : "(closed)";
      expect(answerOf(jobs, unanswered.id)).toBe(automatic);
      expect(retired).toEqual([
        {
          kind: "attention",
          id: `${unanswered.id}/q1`,
          target: "josh/fio#2",
          outcome: automatic,
        },
      ]);
    },
  );

  it("keeps a question that names an open target beside a closed one", async () => {
    const { jobs, actions } = setup();
    const j = asked(jobs, {}, "Merge josh/fio#1 before josh/fio#2?");
    await sweepStale({
      github: new StateGitHub({ "josh/fio#1": "MERGED", "josh/fio#2": "OPEN" }),
      jobs,
      actions,
    });
    expect(answerOf(jobs, j.id)).toBeNull();
  });

  it("dismisses waiting merges and failed writes on a closed target, and keeps comments", async () => {
    const { jobs, actions } = setup();
    const merge = actions.propose("merge_pull_request", { repo: "josh/fio", number: 1 }, "Merge");
    const ready = actions.propose("ready_pr", { repo: "josh/fio", number: 2 }, "Ready");
    const comment = actions.propose(
      "comment_on_issue",
      { repo: "josh/fio", number: 1, body: "thanks" },
      "Comment",
    );
    const stillOpen = actions.propose("merge_pull_request", { repo: "josh/fio", number: 3 }, "M");
    const failed = actions.propose("set_labels", { repo: "josh/fio", number: 1, add: ["x"] }, "L");
    await actions.confirm(failed.id, async () => {
      throw new Error("boom");
    });
    const retired = await sweepStale({
      github: new StateGitHub({
        "josh/fio#1": "MERGED",
        "josh/fio#2": "CLOSED",
        "josh/fio#3": "OPEN",
      }),
      jobs,
      actions,
    });
    expect(actions.get(merge.id)?.status).toBe("dismissed");
    expect(actions.get(ready.id)?.status).toBe("dismissed");
    expect(actions.get(failed.id)?.status).toBe("dismissed");
    expect(actions.get(comment.id)?.status).toBe("proposed");
    expect(actions.get(stillOpen.id)?.status).toBe("proposed");
    expect(retired.filter((r) => r.kind === "write")).toHaveLength(3);
  });

  it("keeps everything when the lookup fails, and makes no query with nothing open", async () => {
    const { jobs, actions } = setup();
    const quiet = new StateGitHub({});
    expect(await sweepStale({ github: quiet, jobs, actions })).toEqual([]);
    expect(quiet.queries).toBe(0);
    const j = asked(jobs, { repo: "josh/fio", number: 1 }, "Merge?");
    const broken = new StateGitHub({});
    broken.graphql = async () => {
      throw new Error("GitHub GraphQL 502");
    };
    expect(await sweepStale({ github: broken, jobs, actions })).toEqual([]);
    expect(answerOf(jobs, j.id)).toBeNull();
  });
});

describe("Watch sweeps", () => {
  it("retires a question within the tick after its PR merged, and records the sweep", async () => {
    const { db, jobs, actions } = setup();
    const j = asked(jobs, { repo: "josh/fio", number: 1 }, "Merge?");
    const gh = new StateGitHub({ "josh/fio#1": "MERGED" });
    const watch = new Watch(db, jobs, "josh", { github: gh, actions });
    await watch.tick({ repos: [], fetched_at: 1, error: null });
    expect(answerOf(jobs, j.id)).toBe("(closed: merged)");
    expect(watch.lastSweep?.retired).toHaveLength(1);
  });

  it("sweeps on a dashboard read at most once a minute", async () => {
    const { db, jobs, actions } = setup();
    asked(jobs, { repo: "josh/fio", number: 1 }, "Merge?");
    const gh = new StateGitHub({ "josh/fio#1": "OPEN" });
    const watch = new Watch(db, jobs, "josh", { github: gh, actions });
    watch.sweepSoon(1_000_000);
    await watch.sweep(1_000_000);
    watch.sweepSoon(1_030_000);
    expect(gh.queries).toBe(1);
    watch.sweepSoon(1_070_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(gh.queries).toBe(2);
  });
});
