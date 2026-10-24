import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/server/db.ts";
import { RepoList } from "../src/server/repos.ts";

describe("RepoList", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("seeds a new table once, so a removal survives a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "fio-repos-"));
    dirs.push(dir);
    const path = join(dir, "fio.db");
    const first = new Store(path);
    const a = new RepoList(first.db, ["josh/fio", "josh/parole"]);
    expect(a.list()).toEqual(["josh/fio", "josh/parole"]);
    expect(a.remove("josh/parole")).toBe(true);
    first.close();

    const second = new Store(path);
    expect(new RepoList(second.db, ["josh/fio", "josh/parole", "josh/new"]).list()).toEqual([
      "josh/fio",
    ]);
    second.close();
  });

  it("keeps the order added and matches names without case", () => {
    const store = new Store(":memory:");
    const r = new RepoList(store.db, ["josh/fio"], 1);
    expect(r.add("josh/zeta", 2)).toBe(true);
    expect(r.add("josh/alpha", 3)).toBe(true);
    expect(r.add("Josh/Fio")).toBe(false);
    expect(r.has("JOSH/ALPHA")).toBe(true);
    expect(r.list()).toEqual(["josh/fio", "josh/zeta", "josh/alpha"]);
    expect(r.remove("josh/nope")).toBe(false);
    expect(r.remove("Josh/Zeta")).toBe(true);
    expect(r.list()).toEqual(["josh/fio", "josh/alpha"]);
  });
});
