import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { provision } from "./provision.ts";
import { shell } from "./shell.ts";
import { subagent } from "./subagent.ts";
import type { JobKind } from "./types.ts";

export const KINDS: JobKind[] = [shell, claudeCode, codex, subagent, provision];
export type { JobKind, KindContext } from "./types.ts";
