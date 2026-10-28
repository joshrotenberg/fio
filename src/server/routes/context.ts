import type { Action } from "../actions.ts";
import type { AppOptions } from "../app.ts";
import type { ChangeStore, ChangesCache } from "../changes.ts";
import type { Store } from "../db.ts";
import type { HealthCheck } from "../health.ts";
import type { OutputFiles } from "../outputs.ts";
import type { Publications } from "../publications.ts";
import type { RepoProfile, RepoProfiles } from "../repoprofile.ts";
import type { ResearchStore } from "../research.ts";
import type { gatherSelf } from "../selfreview.ts";
import type { RepoSettingsStore } from "../settings.ts";
import type { TagStore } from "../tags.ts";
import type { Tool } from "../tools.ts";
import type { UploadFiles } from "../uploads.ts";

/**
 * What `createApp` sets up once and the route modules in this directory share. Each module
 * takes the part it uses.
 */
export type AppContext = {
  store: Store;
  o: AppOptions;
  research: ResearchStore;
  tags: TagStore;
  profiles: RepoProfiles;
  /** A managed repo's profile; one without a seed is queued for it. */
  profileOf: (repo: string) => RepoProfile | undefined;
  /** An item with its tags, after indexing what is pending. */
  tagged: <T extends { id: string }>(source: string, item: T) => T & { tags: string[] };
  uploads: UploadFiles;
  changes: ChangeStore;
  changesCache: ChangesCache;
  publications: Publications;
  outputs: OutputFiles;
  /** Feed new conversation messages to the changes panel. */
  captureMessages: () => void;
  /** Add new conversation messages to the records index. */
  indexMessages: () => void;
  health: () => HealthCheck[];
  settings: RepoSettingsStore;
  /** Whether a repo is private, from the last dashboard, else GitHub. */
  privateOf: (repo: string) => Promise<boolean>;
  /** The capo's read tools; a turn adds the writes. */
  readTools: Tool[];
  contextBudget: number;
  self: () => ReturnType<typeof gatherSelf>;
  staleMs: number;
  /** Confirm a proposed write; `note` false when the chat's tool result is the record. */
  confirmAction: (id: string, note?: boolean) => Promise<Action | undefined>;
};
