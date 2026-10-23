import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
import { ClaudeCodeProvider } from "./claude-code.ts";
import type { Provider } from "./types.ts";

export type ProviderInfo = { id: string; model: string; configured: boolean };

/**
 * Every provider fio knows, built from the environment and the data dir. The capo uses one
 * (`FIO_CAPO_PROVIDER`); subagents will pick among the configured ones.
 */
export class Providers {
  private all = new Map<string, Provider>();
  private apiKey = "";
  readonly info: ProviderInfo[] = [];

  constructor(o: { dataDir: string; env?: NodeJS.ProcessEnv }) {
    const env = o.env ?? process.env;
    const keyFile = join(o.dataDir, "anthropic.key");
    const apiKey =
      env.ANTHROPIC_API_KEY ?? (existsSync(keyFile) ? readFileSync(keyFile, "utf8").trim() : "");
    this.apiKey = apiKey;
    const anthropicModel = env.FIO_ANTHROPIC_MODEL ?? DEFAULT_ANTHROPIC_MODEL;
    if (apiKey) this.all.set("anthropic", new AnthropicProvider({ apiKey, model: anthropicModel }));
    this.info.push({ id: "anthropic", model: anthropicModel, configured: Boolean(apiKey) });

    const claudeModel = env.FIO_CLAUDE_MODEL ?? "sonnet";
    const claude = new ClaudeCodeProvider({ model: claudeModel });
    this.all.set(claude.id, claude);
    this.info.push({ id: claude.id, model: claudeModel, configured: true });
  }

  get(id: string): Provider | undefined {
    return this.all.get(id);
  }

  /** The same provider with another model, for a job whose profile names a tier. */
  withModel(id: string, model: string): Provider {
    const base = this.all.get(id);
    if (!base) throw new Error(`provider ${id} is not configured`);
    if (base.model === model) return base;
    if (id === "anthropic") return new AnthropicProvider({ apiKey: this.apiKey, model });
    if (id === "claude-code") return new ClaudeCodeProvider({ model });
    return base;
  }

  /** The capo's provider: the configured one named in the environment, else the first. */
  capo(env: NodeJS.ProcessEnv = process.env): Provider {
    const wanted = env.FIO_CAPO_PROVIDER;
    if (wanted) {
      const p = this.all.get(wanted);
      if (!p) throw new Error(`FIO_CAPO_PROVIDER=${wanted} is not configured`);
      return p;
    }
    const first = this.all.get("anthropic") ?? this.all.values().next().value;
    if (!first) throw new Error("no provider configured");
    return first;
  }
}
