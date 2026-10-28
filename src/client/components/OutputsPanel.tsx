import type { Outputs } from "../../shared/outputs.ts";
import { relativeTime } from "../lib/format.ts";
import { Muted } from "./Panel.tsx";

export function OutputsPanel({ view }: { view: Outputs }) {
  return (
    <div className="space-y-2 text-sm">
      {view.error && <p className="text-bad [overflow-wrap:anywhere]">{view.error}</p>}
      {!view.outputs.length && !view.error && <Muted>No outputs yet</Muted>}
      {view.outputs.map((file) => (
        <div key={file.path} className="min-w-0">
          <a
            href={file.download_url}
            download
            className="text-brand hover:underline [overflow-wrap:anywhere]"
          >
            {file.path}
          </a>
          <p className="text-xs text-muted">
            {file.bytes.toLocaleString()} bytes · {relativeTime(file.updated_at)}
          </p>
        </div>
      ))}
    </div>
  );
}
