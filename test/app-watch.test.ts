import { expect, it } from "vitest";
import { build } from "./app-harness.ts";
import { FakeGitHub, pull, repo } from "./fakes.ts";

it("validates dependency batch confirmation and returns dependency metadata", async () => {
  const github = new FakeGitHub([
    repo("fio", {
      private: false,
      pulls: [pull(7, { author: "dependabot[bot]", title: "bump hono from 4.1.0 to 4.2.0" })],
    }),
  ]);
  const { app } = build({ github });
  const plan = await app.request("/api/watch", { method: "POST" });
  const view = await plan.json();
  const id = view.work[0]?.id;
  expect(view.work[0]?.dependency).toMatchObject({ bot: "dependabot", major: false });
  const confirm = await app.request("/api/work/dependencies/approve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: [id] }),
  });
  expect(confirm.status).toBe(200);
  expect((await confirm.json()).work[0]?.id).toBe(id);
  for (const body of [{ ids: [] }, { ids: ["missing"] }, { repo: "josh/fio" }]) {
    const res = await app.request("/api/work/dependencies/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(400);
  }
});
