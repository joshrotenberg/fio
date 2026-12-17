// Sample data for the fake transport, taken from real work in this project
// (banco, regia, the adrs dogfood). Counts and times are made up.

import type { Decision, Message, Stream, StreamContext, Task, Worker } from "./types";

export interface Db {
  streams: Stream[];
  tasks: Task[];
  decisions: Decision[];
  workers: Worker[];
  messages: Message[];
  contexts: StreamContext[];
}

export function sampleDb(): Db {
  return {
    streams: [
      {
        id: "banco",
        name: "banco",
        goal: "Round 1: agent review + task",
        state: "moving",
        priority: 1,
      },
      {
        id: "regia",
        name: "regia",
        goal: "Interval 76: scheduling",
        state: "needs-you",
        priority: 1,
      },
      {
        id: "adrs",
        name: "adrs dogfood",
        goal: "Wave 0 with banco",
        state: "needs-you",
        priority: 2,
      },
      {
        id: "reading",
        name: "Datalevin reading",
        goal: "Storage internals, one chapter a week",
        state: "idle",
        priority: 3,
      },
    ],
    tasks: [
      {
        id: "t1",
        stream: "adrs",
        title: "Approve Codex session on the Mac",
        status: "needs-you",
        actor: "you",
        note: "asked 2:12 PM",
        decision: "d-mac",
      },
      {
        id: "t2",
        stream: "regia",
        title: "CLI convergence decision",
        status: "needs-you",
        actor: "you",
        note: "recommendation ready",
        decision: "d-cli",
      },
      {
        id: "t3",
        stream: "banco",
        title: "Cross-review banco 0.1.0-pre.1",
        status: "review",
        actor: "codex",
        note: "3 findings, all fixed",
      },
      {
        id: "t4",
        stream: "regia",
        title: "Unattended worker pools",
        status: "running",
        actor: "claude",
        note: "interval 76 · 35%",
      },
      {
        id: "t5",
        stream: "adrs",
        title: "#434 serde_json bump",
        status: "running",
        actor: "claude",
        note: "W0 · paused, Mac asleep",
      },
      {
        id: "t6",
        stream: "adrs",
        title: "#446 test env scrub",
        status: "scheduled",
        actor: "codex",
        note: "after #434",
      },
      {
        id: "t7",
        stream: "banco",
        title: "Watch open PRs",
        status: "scheduled",
        actor: "claude",
        note: "every hour · next 3:00 PM",
      },
      {
        id: "t8",
        stream: "banco",
        title: "Morning digest",
        status: "scheduled",
        actor: "claude",
        note: "weekdays 8:00 AM",
      },
      {
        id: "t9",
        stream: "reading",
        title: "Summarize the storage chapter",
        status: "scheduled",
        actor: "codex",
        note: "Friday",
      },
      {
        id: "t10",
        stream: "regia",
        title: "Merge regia #90",
        status: "done",
        actor: "claude",
        note: "reviewed by Codex · 1:31 PM",
      },
    ],
    decisions: [
      {
        id: "d-cli",
        stream: "regia",
        question: "Should banco's CLI and regia's ops converge?",
        context:
          "banco and regia already share one op shape. The question is who owns the CLI long term.",
        recommended: "later",
        options: [
          {
            id: "later",
            label: "Keep going, converge later",
            consequence: "banco stays a standalone CLI; regia hosts its op registries.",
          },
          {
            id: "wrap",
            label: "banco wraps regia",
            consequence: "banco becomes a thin CLI over a local regia.",
          },
          {
            id: "own",
            label: "regia owns the CLI",
            consequence: "banco retires; regia gets a CLI that also runs as a server.",
          },
        ],
      },
      {
        id: "d-mac",
        stream: "adrs",
        question: "Start a Codex session on your Mac in ~/src/adrs?",
        context:
          "Codex only runs locally. The session installs banco 0.1.0-pre.1 and starts wave 0.",
        recommended: "yes",
        options: [
          {
            id: "yes",
            label: "Approve session",
            consequence: "Codex starts on the Mac and picks up #434.",
          },
          {
            id: "later",
            label: "Later today",
            consequence: "Wave 0 waits; Claude keeps building in the cloud.",
          },
        ],
      },
    ],
    workers: [
      {
        id: "w1",
        provider: "claude",
        place: "cloud",
        state: "online",
        detail: "3 sessions · subscription",
      },
      {
        id: "w2",
        provider: "codex",
        place: "Josh's Mac",
        state: "waiting",
        detail: "waiting for approval",
      },
    ],
    messages: [
      {
        id: "m1",
        kind: "digest",
        at: "Today 8:00 AM",
        text: "Overnight, 3 streams moved and 1 needs you.",
        items: [
          "banco: agent review + task reached about 66%. Codex reviewed it while you slept.",
          "regia: #90 merged. ADR 25 is accepted, so scheduling starts today.",
          "adrs: wave 0 is ready, but Codex needs your Mac.",
        ],
      },
      {
        id: "m2",
        kind: "user",
        at: "2:04 PM",
        text: "Start adrs wave 0 when the Mac is up. Claude builds, Codex reviews.",
      },
      {
        id: "m3",
        kind: "agent",
        at: "2:04 PM",
        text: "Queued as 3 tasks in adrs. Codex will read the same plan, history and findings Claude wrote, so nobody re-explains anything.",
        actor: "claude",
      },
      {
        id: "m4",
        kind: "op",
        at: "2:04 PM",
        text: "",
        op: "{:op :task/create :input {:stream :adrs :n 3}}",
        actor: "claude",
      },
      {
        id: "m5",
        kind: "check-in",
        at: "2:12 PM",
        text: "Codex only runs on your Mac. Can I start a session there?",
        decision: "d-mac",
      },
    ],
    contexts: [
      {
        stream: "adrs",
        rev: 41,
        readers: ["claude", "codex", "you"],
        sections: [
          {
            name: "Plan",
            meta: "rev 3",
            entries: [
              { text: "Wave 0: #434, #446, #447. Merge after cross-review.", by: "claude" },
              { text: "Codex runs on the Mac only.", by: "you" },
            ],
          },
          {
            name: "Decisions",
            meta: "2",
            entries: [
              { text: "Use banco agent review + task for all of W0.", by: "you" },
              { text: "Defer #442 until W3.", by: "claude" },
            ],
          },
          {
            name: "Findings",
            meta: "4",
            entries: [
              { text: "Cargo.lock also bumps itoa; say so in the PR.", by: "codex" },
              { text: "banco --version prints help (banco #78).", by: "claude" },
            ],
          },
          {
            name: "History",
            meta: "23 events",
            entries: [
              { text: "2:31 PM handoff to Codex for review", by: "claude" },
              { text: "2:40 PM paused: Mac asleep", by: "codex" },
            ],
          },
        ],
      },
    ],
  };
}
