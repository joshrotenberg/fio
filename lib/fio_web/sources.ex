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
  Whether the screens may only show, not settle: true when the node binds
  beyond loopback (`FIO_BIND`), until M3 sign-in.
  """
  @spec read_only?() :: boolean()
  def read_only?, do: Application.get_env(:fio, :screens_read_only, false)

  defp source(key), do: :fio |> Application.fetch_env!(:screen_sources) |> Keyword.fetch!(key)
end
