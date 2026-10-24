/**
 * A stdio MCP server that offers one fio turn's tools to `claude -p` and runs them through the
 * capo: `tools/list` reads them from the turn's URL, `tools/call` posts the call there and
 * returns the result. One process per turn, started by the claude-code provider through
 * `--mcp-config`, no dependencies: newline-delimited JSON-RPC in and out.
 */
import { createInterface } from "node:readline";

type Rpc = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
};

export type Backend = {
  list: () => Promise<
    { name: string; description: string; input_schema: Record<string, unknown> }[]
  >;
  call: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ content: string; is_error: boolean }>;
};

/** Handle one request; notifications get null (nothing to send back). */
export async function handle(msg: Rpc, backend: Backend): Promise<Rpc | null> {
  const reply = (result: unknown): Rpc => ({ jsonrpc: "2.0", id: msg.id, result });
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: (msg.params?.protocolVersion as string) ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fio", version: "1" },
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return reply({});
    case "tools/list": {
      const tools = await backend.list();
      return reply({
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.input_schema,
        })),
      });
    }
    case "tools/call": {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments as Record<string, unknown>) ?? {};
      try {
        const r = await backend.call(name, args);
        return reply({ content: [{ type: "text", text: r.content }], isError: r.is_error });
      } catch (e) {
        return reply({
          content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        });
      }
    }
    default:
      if (msg.id === undefined) return null;
      return {
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `unknown method ${msg.method}` },
      };
  }
}

/** The backend over HTTP: the capo's turn endpoints. */
export function httpBackend(url: string, token: string): Backend {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  return {
    list: async () => {
      const res = await fetch(`${url}/tools`, { headers });
      if (!res.ok) throw new Error(`tools/list: HTTP ${res.status}`);
      return (await res.json()) as Awaited<ReturnType<Backend["list"]>>;
    },
    call: async (name, args) => {
      const res = await fetch(`${url}/tools/${encodeURIComponent(name)}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ input: args }),
      });
      if (!res.ok)
        throw new Error(
          `tools/call ${name}: HTTP ${res.status} ${await res.text().catch(() => "")}`,
        );
      return (await res.json()) as { content: string; is_error: boolean };
    },
  };
}

if (process.argv[1]?.endsWith("mcp-bridge.ts")) {
  const url = process.env.FIO_TURN_URL ?? "";
  const token = process.env.FIO_TOKEN ?? "";
  const backend = httpBackend(url, token);
  const out = (m: Rpc) => process.stdout.write(`${JSON.stringify(m)}\n`);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let msg: Rpc;
    try {
      msg = JSON.parse(line) as Rpc;
    } catch {
      continue;
    }
    const r = await handle(msg, backend);
    if (r) out(r);
  }
}
