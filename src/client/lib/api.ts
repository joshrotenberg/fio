// The client's API calls, one module per area in ./api/. Importers use this index; `api` is
// one object, so tests can spy on its calls.
import { actionsApi } from "./api/actions.ts";
import { chatApi } from "./api/chat.ts";
import { jobsApi } from "./api/jobs.ts";
import { pauseApi } from "./api/pause.ts";
import { recordsApi } from "./api/records.ts";
import { reposApi } from "./api/repos.ts";
import { researchApi } from "./api/research.ts";
import { settingsApi } from "./api/settings.ts";
import { statusApi } from "./api/status.ts";
import { watchApi } from "./api/watch.ts";

export type { ActionView } from "./api/actions.ts";
export { attachChat, Dropped, stopChat, streamChat, TurnRunning } from "./api/chat.ts";
export { AuthError } from "./api/http.ts";
export type { JobsView } from "./api/jobs.ts";
export type { RecordHit } from "./api/records.ts";
export type { RefInfo } from "./api/repos.ts";
export type { ResearchView } from "./api/research.ts";
export type { WatchView } from "./api/watch.ts";

export const api = {
  ...recordsApi,
  ...chatApi,
  ...statusApi,
  ...reposApi,
  ...jobsApi,
  ...watchApi,
  ...researchApi,
  ...actionsApi,
  ...settingsApi,
  ...pauseApi,
};
