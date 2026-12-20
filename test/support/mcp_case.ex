defmodule Fio.MCPCase do
  @moduledoc """
  Calls the node's MCP endpoint in-process, through the real Host, Origin and
  token checks, with `Phoenix.ConnTest`. Later facilities test their tools
  with `call_tool/3` and `list_tools/1`.
  """

  use ExUnit.CaseTemplate

  import Phoenix.ConnTest

  alias Fio.Agents.Feed
  import Plug.Conn

  @endpoint FioWeb.Endpoint

  using do
    quote do
      import Fio.MCPCase
    end
  end

  # Tool calls run in snodo's executor tasks, which are not linked to the
  # test process, so the database sandbox must be shared: tests that use
  # this case cannot be async.
  setup tags do
    if tags[:async], do: raise("use Fio.MCPCase without async: true (shared sandbox)")
    Fio.DataCase.setup_sandbox(tags)

    # Runs after the test's own on_exit callbacks (agents stopped) and before
    # the sandbox owner stops: the feed writes what those jobs changed while
    # this test still owns the connection, not into the next test's.
    on_exit(fn ->
      try do
        Feed.sync()
      catch
        :exit, _ -> :ok
      end
    end)

    :ok
  end

  @doc "The test token for an access level."
  def token({:principal, name}),
    do:
      Application.fetch_env!(:fio, Fio.MCP)[:principals]
      |> Map.fetch!(name)
      |> Map.fetch!("token")

  def token(access), do: Application.fetch_env!(:fio, Fio.MCP)[:tokens] |> Map.fetch!(access)

  @doc "The Host value the endpoint accepts by default."
  def host, do: "localhost:#{FioWeb.Endpoint.config(:http)[:port]}"

  @doc "Posts one JSON-RPC request to /mcp. Returns the conn."
  def rpc(method, params, opts \\ []) do
    headers =
      Keyword.get(opts, :headers, [
        {"host", host()},
        {"authorization", "Bearer " <> token(Keyword.get(opts, :access, :admin))}
      ])

    headers =
      case opts[:context_key] do
        nil -> headers
        key -> headers ++ [{"x-fio-context-key", key}]
      end

    body = %{"jsonrpc" => "2.0", "id" => 1, "method" => method, "params" => params}

    # Set req_headers directly: Plug refuses put_req_header("host", ...), and
    # Bandit passes the real Host header through in req_headers.
    # conn.host follows the Host header, as Bandit sets it from the same value.
    %{build_conn() | req_headers: headers}
    |> with_host_from(headers)
    |> put_req_header("content-type", "application/json")
    |> put_req_header("accept", "application/json, text/event-stream")
    |> put_req_header("mcp-protocol-version", "2025-11-25")
    |> post(Keyword.get(opts, :path, "/mcp"), Jason.encode!(body))
  end

  defp with_host_from(conn, headers) do
    with [host] <- for({"host", v} <- headers, do: v),
         [_, name | port] <- Regex.run(~r/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/, host) do
      port = if port == [], do: 80, else: String.to_integer(hd(port))
      %{conn | host: name |> String.trim_leading("[") |> String.trim_trailing("]"), port: port}
    else
      _ -> conn
    end
  end

  @doc "Waits up to five seconds for `fun` to return true."
  def wait_until(fun, tries \\ 100) do
    cond do
      fun.() -> :ok
      tries == 0 -> ExUnit.Assertions.flunk("condition never held")
      true -> Process.sleep(50) && wait_until(fun, tries - 1)
    end
  end

  @doc "Calls a tool and returns the decoded JSON-RPC response body."
  def call_tool(name, args \\ %{}, opts \\ []) do
    conn = rpc("tools/call", %{"name" => name, "arguments" => args}, opts)
    decode(conn)
  end

  @doc "Lists tool names visible to an access level."
  def list_tools(access \\ :admin) do
    conn = rpc("tools/list", %{}, access: access)
    %{"result" => %{"tools" => tools}} = decode(conn)
    tools
  end

  @doc """
  The fio payload of a tool call: the structured content of a success, or
  the decoded JSON text of an `isError` result.
  """
  def payload!(%{"result" => %{"structuredContent" => sc}}), do: sc

  def payload!(%{"result" => %{"isError" => true, "content" => [%{"text" => text}]}}),
    do: Jason.decode!(text)

  defp decode(conn) do
    body = conn.resp_body

    case get_resp_header(conn, "content-type") do
      ["text/event-stream" <> _] -> body |> sse_last_data() |> Jason.decode!()
      _ -> Jason.decode!(body)
    end
  end

  defp sse_last_data(body) do
    body
    |> String.split("\n")
    |> Enum.filter(&String.starts_with?(&1, "data:"))
    |> List.last()
    |> String.replace_prefix("data:", "")
    |> String.trim()
  end
end
