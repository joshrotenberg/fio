defmodule Fio.Fake do
  @moduledoc """
  Shared plumbing for the fake facilities: the PubSub topic and message
  follow the design's Events convention (topic is the facility's name,
  message `{:<facility>, change}`), so a screen that subscribes to a fake
  facility needs no change when the real one replaces it.
  """

  @doc "Subscribes the caller to a facility's changes."
  @spec subscribe(String.t()) :: :ok | {:error, term()}
  def subscribe(facility), do: Phoenix.PubSub.subscribe(Fio.PubSub, facility)

  @doc "Broadcasts `{facility_atom, change}` on the facility's topic."
  @spec broadcast(atom(), map()) :: :ok | {:error, term()}
  def broadcast(facility, change) when is_atom(facility) do
    Phoenix.PubSub.broadcast(Fio.PubSub, Atom.to_string(facility), {facility, change})
  end

  @doc "Validates that `id` names an open record in `records`."
  @spec find([map()], term()) :: {:ok, map()} | {:error, :not_found, String.t()}
  def find(records, id) do
    case Enum.find(records, &(&1["id"] == id)) do
      nil -> {:error, :not_found, "no such record: #{inspect(id)}"}
      record -> {:ok, record}
    end
  end
end
