defmodule FioWeb.Sources do
  @moduledoc """
  The module a screen reads a facility from, per `config :fio,
  :screen_sources`. Screens call `FioWeb.Sources.attention().list(%{})`, the
  design's function names, so swapping a fake for the real facility is a
  configuration change.
  """

  @doc "The Attention facility (or its stand-in)."
  @spec attention() :: module()
  def attention, do: source(:attention)

  @doc "The Tasks facility (or its stand-in)."
  @spec tasks() :: module()
  def tasks, do: source(:tasks)

  @doc "The Conversation facility (or its stand-in)."
  @spec conversation() :: module()
  def conversation, do: source(:conversation)

  @doc "The Owners facility (or its stand-in)."
  @spec owners() :: module()
  def owners, do: source(:owners)

  @doc """
  Whether the screens may only show, not settle or post: until M3 sign-in,
  true whenever the node may be reached from beyond this machine: it binds
  beyond loopback (`FIO_BIND`, set as `:screens_read_only`), it has a public
  name (`PHX_HOST`), or any allowed Host is not a loopback name.
  """
  @spec read_only?() :: boolean()
  def read_only? do
    Application.get_env(:fio, :screens_read_only, false) or
      System.get_env("PHX_HOST") not in [nil, ""] or
      not Enum.all?(Fio.MCP.state().allowed_hosts, &loopback_host?/1)
  end

  @doc false
  # "localhost", "127.x.y.z" or "[::1]", with or without a port.
  def loopback_host?(entry) do
    name =
      case Regex.run(~r/^(\[[^\]]+\]|[^:]+)(?::\d+)?$/, String.downcase(entry)) do
        [_, name] -> name
        _ -> ""
      end

    name == "localhost" or name == "[::1]" or
      match?({:ok, {127, _, _, _}}, :inet.parse_strict_address(to_charlist(name)))
  end

  defp source(key), do: :fio |> Application.fetch_env!(:screen_sources) |> Keyword.fetch!(key)
end
