import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProviderInfo } from "../../shared/schema.ts";
import { AnthropicProvider, DEFAULT_ANTHROPIC_MODEL } from "./anthropic.ts";
import { ClaudeCodeProvider } from "./claude-code.ts";
import { observedProvider } from "./observed.ts";
import {
  DEFAULT_OPENAI_MODEL,
  DEFAULT_OPENAI_URL,
  type OpenAICompatibleOptions,
  OpenAICompatibleProvider,
} from "./openai.ts";
import type { Provider } from "./types.ts";

export type { ProviderInfo } from "../../shared/schema.ts";

/**
 * Every provider fio knows, built from the environment and the data dir. The capo uses one
 * (`FIO_CAPO_PROVIDER`); subagents will pick among the configured ones.
 */
export class Providers {
  private all = new Map<string, Provider>();
  private apiKey = "";
  /** How each OpenAI-compatible entry was built, so `withModel` can build it again. */
  private compatible = new Map<string, OpenAICompatibleOptions>();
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

    // The capo is a handful of turns a day where judgment matters; subagents get their models by profile.
    const claudeModel = env.FIO_CLAUDE_MODEL ?? "opus";
    const claude = new ClaudeCodeProvider({ model: claudeModel });
    this.all.set(claude.id, claude);
    this.info.push({ id: claude.id, model: claudeModel, configured: true });

    const openaiFile = join(o.dataDir, "openai.key");
    const openaiKey =
      env.OPENAI_API_KEY ?? (existsSync(openaiFile) ? readFileSync(openaiFile, "utf8").trim() : "");
    const openai: OpenAICompatibleOptions = {
      id: "openai",
      baseUrl: env.FIO_OPENAI_URL ?? DEFAULT_OPENAI_URL,
      apiKey: openaiKey,
      model: env.FIO_OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
      maxTokensParam: "max_completion_tokens",
    };
    if (openaiKey) this.addCompatible(openai);
    this.info.push({ id: "openai", model: openai.model, configured: Boolean(openaiKey) });

    // A model server on this machine or the network (Ollama, LM Studio, vLLM). No key.
    const local: OpenAICompatibleOptions = {
      id: "local",
      baseUrl: env.FIO_LOCAL_URL ?? "",
      model: env.FIO_LOCAL_MODEL ?? "",
    };
    const localReady = Boolean(local.baseUrl && local.model);
    if (localReady) this.addCompatible(local);
    this.info.push({ id: "local", model: local.model, configured: localReady });
    for (const info of this.info) {
      info.last_call_at = null;
      info.last_latency_ms = null;
      info.last_error = null;
      const provider = this.all.get(info.id);
      if (provider) this.all.set(info.id, observedProvider(provider, info));
    }
  }

  private addCompatible(o: OpenAICompatibleOptions) {
    const id = o.id ?? "openai";
    this.compatible.set(id, o);
    this.all.set(id, new OpenAICompatibleProvider(o));
  }

  get(id: string): Provider | undefined {
    return this.all.get(id);
  }

  /** The same provider with another model, for a job whose profile names a tier. */
  withModel(id: string, model: string): Provider {
    const base = this.all.get(id);
    if (!base) throw new Error(`provider ${id} is not configured`);
    if (base.model === model) return base;
    const info = this.info.find((i) => i.id === id);
    if (!info) throw new Error(`provider ${id} has no configuration`);
    const observe = (p: Provider) => observedProvider(p, info);
    if (id === "anthropic") return observe(new AnthropicProvider({ apiKey: this.apiKey, model }));
    if (id === "claude-code") return observe(new ClaudeCodeProvider({ model }));
    const compatible = this.compatible.get(id);
    if (compatible) return observe(new OpenAICompatibleProvider({ ...compatible, model }));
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
