defmodule Fio.Fake.Owners do
  @moduledoc """
  Stand-in for `Fio.Owners` (stage two): `list/1` is `owners_list`. Records
  are Owner as in design.md. The sample `state` uses the derived owner
  signal's words, since the navigation shows one status per owner; the real
  signal comes from Attention.
  """

  alias Fio.Fake
  alias Fio.Fake.Store

  @doc "Subscribes to `{:owners, change}` messages."
  @spec subscribe() :: :ok | {:error, term()}
  def subscribe, do: Fake.subscribe("owners")

  @doc "`owners_list`: every owner on this node."
  @spec list(map()) :: {:ok, map()}
  def list(_args), do: {:ok, %{"owners" => Store.get(:owners)}}
end
