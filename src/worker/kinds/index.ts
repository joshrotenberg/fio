import { check } from "./check.ts";
import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { deploy } from "./deploy.ts";
import { lane } from "./lane.ts";
import { provision } from "./provision.ts";
import { shell } from "./shell.ts";
import { subagent } from "./subagent.ts";
import type { JobKind } from "./types.ts";

export const KINDS: JobKind[] = [
  shell,
  check,
  claudeCode,
  codex,
  subagent,
  provision,
  deploy,
  lane,
];
export type { JobKind, KindContext } from "./types.ts";
