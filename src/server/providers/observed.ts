import type { ProviderInfo } from "../../shared/schema.ts";
import type { Provider } from "./types.ts";

/** Measure real calls without probing endpoints or changing the transport contract. */
export function observedProvider(provider: Provider, info: ProviderInfo): Provider {
  const finish = (started: number, error: unknown = null) => {
    info.last_call_at = Date.now();
    info.last_latency_ms = Math.max(0, Math.round(performance.now() - started));
    info.last_error =
      error === null ? null : error instanceof Error ? error.message : String(error);
  };
  return {
    id: provider.id,
    model: provider.model,
    capabilities: provider.capabilities,
    async *stream(req) {
      const started = performance.now();
      let error: unknown = null;
      try {
        yield* provider.stream(req);
      } catch (e) {
        error = e;
        throw e;
      } finally {
        finish(started, error);
      }
    },
    async json(req, schema) {
      const started = performance.now();
      try {
        const result = await provider.json(req, schema);
        finish(started);
        return result;
      } catch (e) {
        finish(started, e);
        throw e;
      }
    },
  };
}
