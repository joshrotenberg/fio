defmodule FioWeb.Sources.Owners do
  @moduledoc """
  The screens' Owners: `owners_list`. Attention changes the derived signal,
  so the shell re-reads owners on `{:attention, _}` as well.
  """

  @doc "Subscribes to `{:owners, change}` messages."
  def subscribe, do: Fio.Owners.subscribe()

  @doc "`owners_list`, each owner with its `signal`."
  def list(args), do: Fio.Owners.list(args)
end
