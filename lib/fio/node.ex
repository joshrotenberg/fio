defmodule Fio.Node do
  @moduledoc """
  This node's identity.

  A node's name is set in configuration (`config :fio, :node_name`, or
  `FIO_NODE_NAME` at runtime) and is the first segment of every record id this
  node creates, so ids stay unique across nodes without any syncing: see
  "Nodes" in `docs/fio2/design.md`.
  """

  @name_format ~r/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/

  @doc "The node's name, for example `\"laptop\"`."
  @spec name() :: String.t()
  def name do
    name = Application.fetch_env!(:fio, :node_name)

    if valid_name?(name),
      do: name,
      else: raise(ArgumentError, "invalid node name #{inspect(name)}: use a-z, 0-9 and -")
  end

  @doc "True when `name` can be a node name: lower case letters, digits and inner dashes."
  @spec valid_name?(term()) :: boolean()
  def valid_name?(name), do: is_binary(name) and Regex.match?(@name_format, name)

  @doc """
  A record id homed on this node: `<node>/<kind>/<local>`.

      iex> Fio.Node.id("owner", "tower-mcp")
      "test-node/owner/tower-mcp"
  """
  @spec id(String.t(), String.t() | integer()) :: String.t()
  def id(kind, local) when is_binary(kind) and (is_binary(local) or is_integer(local)),
    do: "#{name()}/#{kind}/#{local}"

  @doc "Splits a record id into its node, kind and local part."
  @spec parse_id(String.t()) :: {:ok, %{String.t() => String.t()}} | :error
  def parse_id(id) when is_binary(id) do
    case String.split(id, "/", parts: 3) do
      [node, kind, local] when kind != "" and local != "" ->
        if valid_name?(node),
          do: {:ok, %{"node" => node, "kind" => kind, "local" => local}},
          else: :error

      _ ->
        :error
    end
  end

  @doc "The fio application version."
  @spec version() :: String.t()
  def version, do: :fio |> Application.spec(:vsn) |> to_string()

  @doc "Directory for this node's files (database, tokens, text records)."
  @spec data_dir() :: String.t()
  def data_dir, do: Application.fetch_env!(:fio, :data_dir) |> Path.expand()
end
