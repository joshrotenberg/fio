defmodule Fio.MCP do
  @moduledoc """
  The node's MCP endpoint, generated from the facilities' tool declarations
  and served by snodo inside the Phoenix endpoint at `/mcp`.

  `install!/0` runs once at application start: it builds the snodo runtime
  from `Fio.Facilities.tools/0`, loads the bearer tokens, and works out which
  `Host` and `Origin` values to accept. `Fio.MCP.Gate` reads the result.
  """

  alias Fio.MCP.Tokens
  alias Snodo.{Router, Server.Runtime}
  alias Snodo.Transport.Plug, as: SnodoPlug

  @executor Fio.MCP.Executor
  @path "/mcp"
  @request_timeout :timer.minutes(11)
  @protocols [
    Snodo.Protocol.V2026_07_28,
    Snodo.Protocol.V2025_11_25,
    Snodo.Protocol.V2025_06_18
  ]

  @doc "The path the endpoint is served at."
  @spec path() :: String.t()
  def path, do: @path

  @doc "The executor child spec; start it before the Phoenix endpoint."
  @spec executor_child_spec() :: {module(), keyword()}
  def executor_child_spec do
    {Snodo.Server.Executor,
     name: @executor, max_concurrency: 32, max_queue: 128, default_timeout: @request_timeout}
  end

  @doc "The snodo runtime for this node's tools."
  @spec runtime() :: Runtime.t()
  def runtime do
    router =
      Enum.reduce(Fio.Facilities.tools(), Router.new(), &Router.register_tool(&2, &1.tool_module))

    Runtime.new(
      router: router,
      protocols: @protocols,
      capabilities: %{"tools" => %{}},
      # Fio.Facility.Call validates input and output itself, so bad input is
      # fio's invalid_input shape and is recorded like any call. snodo still
      # refuses a call that misses a required key before it gets there.
      schema_validator: Snodo.Schema.Validator.Passthrough,
      authorization: {Fio.MCP.Policy, []},
      server_info: %{"name" => "fio-#{Fio.Node.name()}", "version" => Fio.Node.version()},
      instructions:
        "fio node #{Fio.Node.name()}. Tools are named <facility>_<verb>. Every result is " <>
          "{ok: true, ...} or {ok: false, error: {code, message}}."
    )
  end

  @doc """
  Builds the runtime, loads tokens and the Host/Origin allow lists, and keeps
  them for `Fio.MCP.Gate`. Called from `Fio.Application.start/2`.
  """
  @spec install!() :: :ok
  def install! do
    config = Application.get_env(:fio, __MODULE__, [])
    port = endpoint_port()
    hosts = Keyword.get(config, :allowed_hosts) || default_hosts(port)
    origins = config |> Keyword.get(:allowed_origins, []) |> Enum.map(&normalize_origin/1)

    snodo =
      SnodoPlug.init(
        runtime: runtime(),
        executor: @executor,
        path: @path,
        request_timeout: @request_timeout,
        allowed_hosts: hosts,
        allowed_origin_hosts: Enum.map(origins, &origin_host/1)
      )

    :persistent_term.put(__MODULE__, %{
      snodo: snodo,
      tokens: Tokens.load!(Fio.Node.data_dir()),
      allowed_hosts: hosts,
      allowed_origins: origins,
      tools: Map.new(Fio.Facilities.tools(), &{&1.name, &1})
    })

    :ok
  end

  @doc false
  @spec state() :: map()
  def state, do: :persistent_term.get(__MODULE__)

  @doc "A served tool by name."
  @spec tool(String.t()) :: {:ok, Fio.Facility.Tool.t()} | :error
  def tool(name), do: Map.fetch(state().tools, name)

  @doc false
  def normalize_origin(origin), do: origin |> String.trim() |> String.downcase()

  defp default_hosts(port), do: ["localhost:#{port}", "127.0.0.1:#{port}", "[::1]:#{port}"]

  defp endpoint_port do
    Application.get_env(:fio, FioWeb.Endpoint, [])
    |> Keyword.get(:http, [])
    |> Keyword.get(:port, 4747)
  end

  defp origin_host(origin) do
    %URI{host: h, port: p} = URI.parse(origin)
    host = if String.contains?(h || "", ":"), do: "[#{h}]", else: h
    if p, do: "#{host}:#{p}", else: host
  end
end
