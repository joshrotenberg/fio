import { join } from "node:path";
import { ActionStore } from "../src/server/actions.ts";
import { createApp } from "../src/server/app.ts";
import { Store } from "../src/server/db.ts";
import { DashboardCache } from "../src/server/github.ts";
import { JobStore } from "../src/server/jobs.ts";
import { RecordStore } from "../src/server/records.ts";
import { RepoList } from "../src/server/repos.ts";
import { Watch } from "../src/server/watch.ts";
import { done, FakeGitHub, FakeProvider, repo, text } from "./fakes.ts";

/** The app as most route tests build it: in-memory stores, fake GitHub and capo. */
export function build(
  o: {
    token?: string;
    provider?: FakeProvider;
    github?: FakeGitHub;
    store?: Store;
    outputsDir?: string;
    uploadsDir?: string;
    contextBudget?: number;
  } = {},
) {
  const store = o.store ?? new Store(":memory:");
  const github = o.github ?? new FakeGitHub([repo("fio"), repo("parole")]);
  const capo = o.provider ?? new FakeProvider([[text("hello"), done()]]);
  const jobs = new JobStore(store.db);
  const watch = new Watch(store.db, jobs, "josh");
  const actions = new ActionStore(store.db);
  const records = new RecordStore(store.db, {
    notesDir: o.outputsDir ? join(o.outputsDir, "notes") : undefined,
  });
  const repos = new RepoList(store.db, ["josh/fio", "josh/parole"]);
  const app = createApp(store, {
    token: o.token ?? "",
    jobs,
    watch,
    actions,
    records,
    outputsDir: o.outputsDir,
    uploadsDir: o.uploadsDir,
    summarizeEvery: 0,
    contextBudget: o.contextBudget,
    capo,
    providers: [{ id: "fake", model: "fake-1", configured: true }],
    github,
    dashboard: new DashboardCache(github, () => repos.list()),
    repos,
  });
  return { app, store, github, capo, jobs, actions, records, repos };
}

/** A server-sent event stream, as event and parsed data. */
export async function sse(res: Response): Promise<{ event: string; data: unknown }[]> {
  const body = await res.text();
  return body
    .split("\n\n")
    .filter((c) => c.trim())
    .map((chunk) => ({
      event: /^event: (.*)$/m.exec(chunk)?.[1] ?? "",
      data: JSON.parse(/^data: (.*)$/m.exec(chunk)?.[1] || "null"),
    }));
}
