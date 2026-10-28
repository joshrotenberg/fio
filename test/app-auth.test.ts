import { describe, expect, it } from "vitest";
import { build } from "./app-harness.ts";

describe("app", () => {
  it("requires the token when one is set, by query, cookie, or bearer", async () => {
    const { app } = build({ token: "secret" });
    expect((await app.request("/api/status")).status).toBe(401);
    expect((await app.request("/api/changes")).status).toBe(401);
    expect((await app.request("/api/status?k=secret")).status).toBe(200);
    expect(
      (await app.request("/api/status", { headers: { Authorization: "Bearer secret" } })).status,
    ).toBe(200);
    const login = await app.request("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "secret" }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get("set-cookie")).toContain("k=secret");
  });
});
