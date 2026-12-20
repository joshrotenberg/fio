defmodule Fio.MCP.Gate do
  @moduledoc """
  Serves `/mcp` from the Phoenix endpoint. Mount it before `Plug.Parsers`:
  snodo reads the body itself. Every other path (the screens) gets the same
  Host check, step 1 below, and an Origin check on every request, the first
  GET included: an `Origin` header, when present, must name this node (the
  host and port the request reached, or the endpoint's URL) or a configured
  allowed origin. Then it passes through.

  Checks, in this order (ported from gen_agent_server's
  `GenAgentServer.MCP.RequestGate`):

    1. Exactly one `Host` header, naming an allowed host (by default
       `localhost`, `127.0.0.1` or `[::1]` with the endpoint's port). DNS
       rebinding protection. Otherwise 403.
    2. Zero or one `Origin` header; when present it must be in the
       configured `allowed_origins` (none by default). Otherwise 403.
    3. `Authorization: Bearer <token>` naming one of the three tokens. The
       token's level becomes the caller's access. Otherwise 401.
  """

  @behaviour Plug

  import Plug.Conn

  alias Fio.MCP.Tokens
  alias Snodo.Transport.Plug, as: SnodoPlug

  @impl true
  def init(opts), do: opts

  @impl true
  def call(%Plug.Conn{request_path: path} = conn, _opts) do
    state = Fio.MCP.state()

    cond do
      path == Fio.MCP.path() -> conn |> serve(state) |> halt()
      host_ok?(conn, state) -> conn
      true -> conn |> send_resp(403, "") |> halt()
    end
  end

  # A session's context key (see Fio.Context), hashed at once so nothing past
  # the gate holds the key itself. One well-formed value, or none.
  defp context_key_hash([key]) when byte_size(key) in 16..128,
    do: :crypto.hash(:sha256, key) |> Base.encode16(case: :lower)

  defp context_key_hash(_), do: nil

  defp host_ok?(conn, state) do
    with {:ok, conn} <- authority(conn),
         :ok <- check_host(get_req_header(conn, "host"), state.allowed_hosts),
         :ok <- screen_origin(conn, state.allowed_origins) do
      true
    else
      _ -> false
    end
  rescue
    _ -> false
  end

  defp serve(conn, state) do
    with {:ok, conn} <- authority(conn),
         :ok <- check_host(get_req_header(conn, "host"), state.allowed_hosts),
         :ok <- check_origin(get_req_header(conn, "origin"), state.allowed_origins),
         {:ok, access, principal} <-
           authenticate(get_req_header(conn, "authorization"), state.tokens) do
      conn
      |> assign(:mcp_auth, %{
        access: access,
        principal: principal,
        context_key_hash: context_key_hash(get_req_header(conn, "x-fio-context-key"))
      })
      |> SnodoPlug.call(state.snodo)
    else
      :forbidden ->
        send_resp(conn, 403, "")

      :unauthorized ->
        conn |> put_resp_header("www-authenticate", "Bearer") |> send_resp(401, "")
    end
  rescue
    # Whatever a hostile header does to the parsers, the answer is a 403.
    e in [ArgumentError, MatchError, FunctionClauseError] ->
      _ = e
      send_resp(conn, 403, "")
  end

  # The authority Bandit routed by (conn.host and conn.port: the Host
  # header, an HTTP/2 :authority, or an absolute-form target) must agree with
  # the Host header. With no Host header (HTTP/2 with :authority only), one is
  # added from conn so this gate and snodo check the same value.
  defp authority(conn) do
    case get_req_header(conn, "host") do
      [] ->
        {:ok, %{conn | req_headers: [{"host", authority_of(conn)} | conn.req_headers]}}

      [host] ->
        if routed_host?(host, conn), do: {:ok, conn}, else: :forbidden

      _repeated ->
        :forbidden
    end
  end

  defp routed_host?(host, conn) do
    case parse_authority(String.trim(host)) do
      {:ok, name, _port} -> same_host?(strip_brackets(name), strip_brackets(conn.host))
      :error -> false
    end
  end

  defp authority_of(%Plug.Conn{host: host, port: port}) do
    host =
      if String.contains?(host, ":") and not String.starts_with?(host, "["),
        do: "[#{host}]",
        else: host

    "#{host}:#{port}"
  end

  defp strip_brackets(name), do: name |> String.trim_leading("[") |> String.trim_trailing("]")

  @doc false
  def check_host([host], allowed) do
    host = String.trim(host)

    with true <- visible_ascii?(host),
         {:ok, name, port} <- parse_authority(host),
         true <- Enum.any?(allowed, &host_allowed?(&1, name, port)) do
      :ok
    else
      _ -> :forbidden
    end
  end

  # Missing or repeated Host headers are ambiguous.
  def check_host(_other, _allowed), do: :forbidden

  # The screens: no Origin, this node's own, or an allowed one.
  defp screen_origin(conn, allowed) do
    case get_req_header(conn, "origin") do
      [] ->
        :ok

      [origin] ->
        if own_origin?(origin, conn), do: :ok, else: check_origin([origin], allowed)

      _repeated ->
        :forbidden
    end
  end

  defp own_origin?(origin, conn) do
    [host] = get_req_header(conn, "host")

    case well_formed_origin(origin) do
      {:ok, origin, %URI{scheme: scheme, host: h, port: port}} ->
        (scheme == Atom.to_string(conn.scheme) and same_authority?(host, h, port)) or
          origin == endpoint_origin()

      :error ->
        false
    end
  end

  # scheme://host[:port] and nothing else.
  defp well_formed_origin(origin) do
    origin = Fio.MCP.normalize_origin(origin)

    case URI.parse(origin) do
      %URI{scheme: s, host: h, userinfo: nil, path: nil, query: nil, fragment: nil} = uri
      when s in ["http", "https"] and is_binary(h) and h != "" ->
        {:ok, origin, uri}

      _ ->
        :error
    end
  end

  defp endpoint_origin, do: String.downcase(FioWeb.Endpoint.url())

  @doc """
  The Origin check for the screens' LiveView socket (websocket and
  longpoll), which Phoenix serves before any plug: the origin must be well
  formed and be the endpoint's own URL, an allowed origin, or name an
  allowed Host with its scheme's port.
  """
  @spec socket_origin?(URI.t()) :: boolean()
  def socket_origin?(%URI{} = uri) do
    state = Fio.MCP.state()

    case well_formed_origin(URI.to_string(uri)) do
      {:ok, origin, %URI{scheme: scheme, host: h, port: port}} ->
        origin == endpoint_origin() or origin in state.allowed_origins or
          (scheme == "http" and Enum.any?(state.allowed_hosts, &same_authority?(&1, h, port)))

      :error ->
        false
    end
  end

  # The Host header names the origin's host and port (a Host without a port
  # means the scheme's default, which URI.parse fills in for the origin).
  defp same_authority?(host_header, origin_host, origin_port) do
    case parse_authority(String.trim(host_header)) do
      {:ok, name, port} ->
        same_host?(strip_brackets(name), origin_host) and
          (port == origin_port or (is_nil(port) and origin_port in [80, 443]))

      :error ->
        false
    end
  end

  @doc false
  def check_origin([], _allowed), do: :ok

  def check_origin([origin], allowed),
    do: if(Fio.MCP.normalize_origin(origin) in allowed, do: :ok, else: :forbidden)

  def check_origin(_repeated, _allowed), do: :forbidden

  defp authenticate(["Bearer " <> given], tokens) do
    case Tokens.access_for(tokens, String.trim(given)) do
      {:ok, access, principal} -> {:ok, access, principal}
      :error -> :unauthorized
    end
  end

  defp authenticate(_missing_or_repeated, _tokens), do: :unauthorized

  defp visible_ascii?(bin),
    do: bin != "" and for(<<b <- bin>>, b not in 0x21..0x7E, do: b) == []

  # An allowed entry "host:port" pins the port; a bare "host" accepts any
  # port (for a node behind a proxy that serves on 443). Names compare case
  # insensitively; IPv6 literals compare as addresses.
  defp host_allowed?(entry, name, port) do
    case parse_authority(entry) do
      {:ok, allowed_name, nil} -> same_host?(allowed_name, name)
      {:ok, allowed_name, allowed_port} -> same_host?(allowed_name, name) and allowed_port == port
      :error -> false
    end
  end

  defp same_host?(a, b) do
    a = String.downcase(a)
    b = String.downcase(b)
    a == b or (ip(a) != :error and ip(a) == ip(b))
  end

  defp ip("[" <> rest), do: rest |> String.trim_trailing("]") |> to_charlist() |> parse_ip()
  defp ip(name), do: name |> to_charlist() |> parse_ip()

  defp parse_ip(chars) do
    case :inet.parse_strict_address(chars) do
      {:ok, addr} -> addr
      {:error, _} -> :error
    end
  end

  defp parse_authority(value) do
    case Regex.run(~r/^(\[[^\[\]]+\]|[^:\[\]]+)(?::(\d{1,5}))?$/, value) do
      [_, name] -> {:ok, name, nil}
      [_, name, port] -> {:ok, name, String.to_integer(port)}
      _ -> :error
    end
  end
end
