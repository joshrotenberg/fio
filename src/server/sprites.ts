import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canRun } from "../shared/jobs.ts";
import type { JobStore } from "./jobs.ts";

const exec = promisify(execFile);

/**
 * Sprite workers: the same worker code, running as a service on a Sprite with FIO_URL
 * pointing at the capo. A Sprite sleeps when idle and its worker stops polling, so the capo
 * wakes one when work waits that no live worker can take.
 */
export type SpriteWorker = { name: string; last_wake: number | null; last_error: string | null };

export type SpritesOptions = {
  names: string[];
  /** Minimum time between wakes of one Sprite. */
  wakeMs?: number;
  /** How to wake a Sprite; the real one runs `sprite exec -s <name> -- true`. */
  wake?: (name: string) => Promise<void>;
  log?: (line: string) => void;
};

export const wakeWithCli = async (name: string): Promise<void> => {
  await exec("sprite", ["exec", "-s", name, "--no-stdin", "--", "true"], { timeout: 60_000 });
};

export class Sprites {
  private state = new Map<string, SpriteWorker>();
  private wakeMs: number;
  private wake: (name: string) => Promise<void>;
  private log: (line: string) => void;

  constructor(o: SpritesOptions) {
    for (const name of o.names) this.state.set(name, { name, last_wake: null, last_error: null });
    this.wakeMs = o.wakeMs ?? 5 * 60_000;
    this.wake = o.wake ?? wakeWithCli;
    this.log = o.log ?? (() => {});
  }

  list(): SpriteWorker[] {
    return [...this.state.values()];
  }

  /**
   * Wake Sprites whose workers are not live when queued work waits that no live worker can
   * take. Returns the names woken. Called on a timer and after an enqueue.
   */
  async wakeIfNeeded(jobs: JobStore, now = Date.now()): Promise<string[]> {
    if (!this.state.size) return [];
    const queued = jobs.list({ status: "queued", limit: 50 });
    if (!queued.length) return [];
    const live = jobs.liveWorkers(now);
    const idle = (w: (typeof live)[number]) => w.running < w.max_jobs;
    const unserved = queued.some(
      (j) => !live.some((w) => idle(w) && w.kinds.includes(j.kind) && canRun(w, j.needs)),
    );
    if (!unserved) return [];
    const woken: string[] = [];
    for (const s of this.state.values()) {
      if (live.some((w) => w.place === "sprite" && w.id === s.name)) continue;
      if (s.last_wake && now - s.last_wake < this.wakeMs) continue;
      s.last_wake = now;
      try {
        await this.wake(s.name);
        s.last_error = null;
        woken.push(s.name);
        this.log(`woke ${s.name} for ${queued.length} queued job(s)`);
      } catch (e) {
        s.last_error = e instanceof Error ? e.message : String(e);
        this.log(`could not wake ${s.name}: ${s.last_error}`);
      }
    }
    return woken;
  }
}
