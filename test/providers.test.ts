import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubApi } from "../src/server/github.ts";
import { renderDashboard } from "../src/server/prompts.ts";
import {
  ClaudeCodeProvider,
  renderConversation,
  renderTools,
} from "../src/server/providers/claude-code.ts";
import { pull, repo } from "./fakes.ts";

describe("renderConversation", () => {
  it("renders text turns and summarizes tool activity", () => {
    const out = renderConversation([
      { role: "user", parts: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Looking." },
          { type: "tool_call", id: "c", name: "list_issues", input: {} },
        ],
      },
      {
        role: "user",
        parts: [
          {
            type: "tool_result",
            call_id: "c",
            name: "list_issues",
            content: "[]",
            is_error: false,
          },
        ],
      },
      { role: "assistant", parts: [{ type: "text", text: "None open." }] },
      { role: "user", parts: [{ type: "text", text: "thanks" }] },
    ]);
    expect(out).toBe(
      [
        "User: hi",
        "fio: Looking.",
        "fio called list_issues with {}",
        "Result of list_issues:\n[]",
        "fio: None open.",
        "User: thanks",
        "fio:",
      ].join("\n\n"),
    );
  });
});

describe("renderDashboard", () => {
  it("lists repos and their pull requests", () => {
    const out = renderDashboard({
      fetched_at: Date.UTC(2026, 9, 23),
      error: null,
      repos: [
        repo("fio", {
          pulls: [
            pull(1, { title: "feat: scaffold", draft: true, branch: "feat/x", checks: "none" }),
          ],
        }),
      ],
    });
    expect(out).toContain("- josh/fio: 3 open issues, 1 open PRs");
    expect(out).toContain(
      "PR #1 feat: scaffold (feat/x, draft, by josh, checks none, mergeable, review none, +10 -2)",
    );
  });
});

describe("GitHubApi.dashboard", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("maps the GraphQL shape and check rollups", async () => {
    const node = (name: string, state: string | null) => ({
      nameWithOwner: `josh/${name}`,
      url: `https://github.com/josh/${name}`,
      isPrivate: true,
      squashMergeAllowed: false,
      mergeCommitAllowed: true,
      rebaseMergeAllowed: true,
      pushedAt: "2026-10-23T10:00:00Z",
      defaultBranchRef: { name: "main" },
      issues: { totalCount: 2 },
      pullRequests: {
        nodes: [
          {
            number: 7,
            title: "fix: x",
            url: "u",
            isDraft: false,
            createdAt: "2026-10-20T10:00:00Z",
            authorAssociation: "OWNER",
            files: { totalCount: 105, nodes: [{ path: "src/app.ts" }] },
            closingIssuesReferences: { nodes: [{ number: 3 }] },
            updatedAt: "2026-10-23T11:00:00Z",
            headRefName: "fix/x",
            headRefOid: "abc123",
            mergeable: "CONFLICTING",
            reviewDecision: "APPROVED",
            additions: 5,
            deletions: 1,
            body: null,
            author: { login: "josh", __typename: "User" },
            labels: { nodes: [{ name: "p1" }] },
            commits: {
              totalCount: 4,
              nodes: [{ commit: { statusCheckRollup: state ? { state } : null } }],
            },
          },
        ],
      },
      openIssues: {
        nodes: [
          {
            number: 3,
            title: "feat: y",
            url: "u3",
            updatedAt: "2026-10-23T09:00:00Z",
            author: { login: "someone", __typename: "Bot" },
            authorAssociation: "CONTRIBUTOR",
            createdAt: "2026-10-19T10:00:00Z",
            labels: { nodes: [] },
            closedByPullRequestsReferences: {
              nodes: [
                { number: 7, state: "OPEN" },
                { number: 2, state: "MERGED" },
              ],
            },
          },
        ],
      },
    });
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const q = JSON.parse(String(init?.body)).query as string;
      expect(q).toContain('r0: repository(owner: "josh", name: "a")');
      return new Response(
        JSON.stringify({ data: { r0: node("a", "SUCCESS"), r1: node("b", null) } }),
      );
    });
    vi.stubGlobal("fetch", fetch);
    const gh = new GitHubApi("tok");
    const repos = await gh.dashboard(["josh/a", "josh/b"]);
    expect(repos.map((r) => [r.name, r.open_issues, r.pulls[0]?.checks])).toEqual([
      ["a", 2, "success"],
      ["b", 2, "none"],
    ]);
    expect(repos[0]?.pulls[0]).toMatchObject({
      mergeable: "conflicting",
      review: "approved",
      created_at: "2026-10-20T10:00:00Z",
      author_type: "User",
      author_association: "OWNER",
      changed_files: 105,
      linked_issues: [3],
      labels: ["p1"],
    });
    expect(repos[0]?.merge_methods).toEqual(["merge", "rebase"]);
    expect(repos[0]?.issues[0]).toMatchObject({
      number: 3,
      author: "someone",
      linked_prs: [7],
      author_type: "Bot",
      author_association: "CONTRIBUTOR",
      created_at: "2026-10-19T10:00:00Z",
    });
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer tok" });
  });
});

describe("ClaudeCodeProvider with tools", () => {
  const tools = [
    {
      name: "echo",
      description: "Echoes",
      input_schema: { type: "object", properties: { what: { type: "string" } } },
    },
  ];
  const claudeJson = (structured: unknown) => ({
    stdout: JSON.stringify({
      is_error: false,
      structured_output: structured,
      usage: { input_tokens: 5, output_tokens: 2 },
    }),
    stderr: "",
    code: 0,
  });

  it("asks for a structured turn and yields text, tool calls, and a tool_calls stop", async () => {
    const calls: string[][] = [];
    let system = "";
    let stdin = "";
    let systemPath = "";
    const p = new ClaudeCodeProvider({
      exec: async (args, _cwd, _signal, input) => {
        calls.push(args);
        systemPath = args[args.indexOf("--system-prompt-file") + 1] ?? "";
        system = readFileSync(systemPath, "utf8");
        stdin = input ?? "";
        return claudeJson({
          text: "Looking.",
          tool_calls: [{ name: "echo", input: { what: "hi" } }],
        });
      },
    });
    expect(p.capabilities.tools).toBe(true);
    const events = [];
    for await (const e of p.stream({
      system: "sys",
      messages: [{ role: "user", parts: [{ type: "text", text: "go" }] }],
      tools,
    }))
      events.push(e);
    expect(events.map((e) => e.type)).toEqual(["text", "tool_call", "done"]);
    expect(events[1]).toMatchObject({ name: "echo", input: { what: "hi" } });
    expect(events[2]).toMatchObject({
      stop: "tool_calls",
      usage: { input_tokens: 5, output_tokens: 2 },
    });
    const args = calls[0] ?? [];
    // Neither the system prompt nor the conversation rides on the command line (E2BIG).
    expect(system).toContain("- echo: Echoes");
    expect(stdin).toBe("User: go\n\nfio:");
    expect(args.join(" ")).not.toContain("User: go");
    expect(args).not.toContain("--system-prompt");
    expect(existsSync(systemPath)).toBe(false);
    expect(args[args.indexOf("--json-schema") + 1]).toContain("tool_calls");
  });

  it("ends the turn when no calls come back", async () => {
    const p = new ClaudeCodeProvider({
      exec: async () => claudeJson({ text: "Done.", tool_calls: [] }),
    });
    const events = [];
    for await (const e of p.stream({
      system: "",
      messages: [{ role: "user", parts: [{ type: "text", text: "x" }] }],
      tools,
    }))
      events.push(e);
    expect(events).toMatchObject([
      { type: "text", text: "Done." },
      { type: "done", stop: "end" },
    ]);
  });

  it("renders the tool catalog with schemas", () => {
    expect(renderTools(tools)).toContain('input schema: {"type":"object"');
  });
});

describe("claude -p stream with a long conversation", () => {
  it.each([false, true])("sends long conversations on stdin, with images %j", async (images) => {
    const dir = mkdtempSync(join(tmpdir(), "fio-fake-claude-"));
    const seen = join(dir, "seen.json");
    const fake = join(dir, "claude");
    writeFileSync(
      fake,
      `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const file = args[args.indexOf("--system-prompt-file") + 1];
  const image = args.includes("--input-format") ? JSON.parse(input).message.content.find((p) => p.type === "image") : null;
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, input: input.length, image, system: fs.readFileSync(file, "utf8").length, file }));
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
  out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } } });
  out({ type: "result", usage: { input_tokens: 1, output_tokens: 1 } });
});
`,
    );
    chmodSync(fake, 0o755);
    const big = "x".repeat(300_000);
    const p = new ClaudeCodeProvider({ command: fake });
    const events = [];
    for await (const e of p.stream({
      system: `sys ${big}`,
      messages: [
        {
          role: "user",
          parts: [
            { type: "text", text: big },
            ...(images
              ? [
                  {
                    type: "image" as const,
                    id: "00000000-0000-4000-8000-000000000001",
                    name: "image.png",
                    media_type: "image/png" as const,
                    bytes: 5,
                    data: "aW1hZ2U=",
                  },
                ]
              : []),
          ],
        },
      ],
    }))
      events.push(e);
    expect(events.map((e) => e.type)).toEqual(["text", "done"]);
    const s = JSON.parse(readFileSync(seen, "utf8"));
    expect(s.input).toBeGreaterThan(300_000);
    expect(s.system).toBeGreaterThan(300_000);
    expect(s.args.join(" ").length).toBeLessThan(1000);
    expect(s.image).toEqual(
      images
        ? { type: "image", source: { type: "base64", media_type: "image/png", data: "aW1hZ2U=" } }
        : null,
    );
    expect(existsSync(s.file)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});
