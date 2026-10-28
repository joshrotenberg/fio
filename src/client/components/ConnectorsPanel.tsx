import type { Status } from "../../shared/schema.ts";
import { relativeTime } from "../lib/format.ts";

export function ConnectorsPanel({ status }: { status: Status }) {
  const github = status.github;
  return (
    <div className="space-y-3 text-sm [overflow-wrap:anywhere]">
      <div>
        <h3 className="font-medium">GitHub</h3>
        <p>{github.configured ? "Token configured" : "Not configured"}</p>
        <p className="text-muted">Login: {github.login ?? "unknown"}</p>
        <p className="text-muted">
          Scopes:{" "}
          {github.scopes == null ? "not reported" : github.scopes.join(", ") || "none reported"}
        </p>
        {github.error && <p className="text-bad">Last error: {github.error}</p>}
      </div>
      {status.providers.map((p) => (
        <div key={p.id}>
          <h3 className="font-medium">{p.id}</h3>
          <p>
            {p.configured ? "Configured" : "Not configured"}
            {p.model ? ` / ${p.model}` : ""}
          </p>
          <p className="text-muted">
            Last call: {p.last_call_at == null ? "none observed" : relativeTime(p.last_call_at)}
          </p>
          <p className="text-muted">
            Last latency: {p.last_latency_ms == null ? "not measured" : `${p.last_latency_ms} ms`}
          </p>
          <p className={p.last_error ? "text-bad" : "text-muted"}>
            Last error: {p.last_error ?? "none recorded"}
          </p>
        </div>
      ))}
    </div>
  );
}
