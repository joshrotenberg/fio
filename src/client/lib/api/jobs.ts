import type { Job, JobEvent, WorkerInfo, WorkersView } from "../../../shared/jobs.ts";
import { json, req } from "./http.ts";

export type JobsView = {
  jobs: Job[];
  /** Jobs with unanswered attention items, whatever their age. */
  open_attention?: Job[];
  workers: WorkerInfo[];
  live: string[];
  sprites: { name: string; last_wake: number | null; last_error: string | null }[];
  usage: Record<string, number>;
  harnesses: string[];
};

/** The job queue, answers, and workers. */
export const jobsApi = {
  jobs: () =>
    req<{
      jobs: Job[];
      open_attention: Job[];
      workers: WorkerInfo[];
      live: string[];
      sprites: { name: string; last_wake: number | null; last_error: string | null }[];
      usage: Record<string, number>;
      harnesses: string[];
    }>("/api/jobs?limit=30"),
  workers: () => req<WorkersView>("/api/workers"),
  restartWorker: (id: string) =>
    req<{ requested: boolean }>(
      `/api/workers/${encodeURIComponent(id)}/restart`,
      json("POST", { request: true }),
    ),
  job: (id: string) => req<{ job: Job; events: JobEvent[] }>(`/api/jobs/${id}`),
  answer: (id: string, item: string, answer: string) =>
    req<Job>(`/api/jobs/${id}/answer`, json("POST", { item, answer })),
};
