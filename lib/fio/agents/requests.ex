defmodule Fio.Agents.Requests do
  @moduledoc false
  # Idempotency for tools that start something. The first call with a key
  # claims it before doing the work and stores its result after; a repeat with
  # the same arguments gets that result back.
  use Ecto.Schema

  import Ecto.Query, only: [from: 2]

  alias Fio.Repo

  @primary_key {:key, :string, autogenerate: false}
  schema "agents_requests" do
    field :tool, :string
    field :fingerprint, :string
    field :result, :string
    field :inserted_at, :utc_datetime_usec
  end

  @doc """
  Runs `fun` once per `key`. Returns what `fun` returned the first time, for
  a repeat with the same tool and arguments. `fun` must return
  `{:ok, map}` or `{:error, code, message}`; only a success is kept, so a
  failed first call frees the key for a retry.
  """
  def once(nil, _tool, _args, fun), do: fun.()

  def once(key, tool, args, fun) do
    fingerprint = fingerprint(tool, args)

    row = %{
      key: key,
      tool: tool,
      fingerprint: fingerprint,
      result: nil,
      inserted_at: DateTime.utc_now()
    }

    # One row inserted means this call claimed the key.
    case Repo.insert_all(__MODULE__, [row], on_conflict: :nothing, conflict_target: :key) do
      {1, _} -> run(key, fun)
      {0, _} -> repeat(key, tool, fingerprint)
    end
  end

  defp run(key, fun) do
    case fun.() do
      {:ok, payload} = ok ->
        Repo.update_all(
          from(r in __MODULE__, where: r.key == ^key),
          set: [result: Jason.encode!(payload)]
        )

        ok

      other ->
        Repo.delete_all(from(r in __MODULE__, where: r.key == ^key))
        other
    end
  end

  defp repeat(key, tool, fingerprint) do
    case Repo.get(__MODULE__, key) do
      %{tool: ^tool, fingerprint: ^fingerprint, result: result} when is_binary(result) ->
        {:ok, Jason.decode!(result)}

      %{tool: ^tool, fingerprint: ^fingerprint} ->
        {:error, :conflict, "a call with this idempotency_key is still running"}

      %{} ->
        {:error, :conflict, "idempotency_key was already used with other arguments"}

      nil ->
        {:error, :conflict, "idempotency_key is being released; try again"}
    end
  end

  defp fingerprint(tool, args) do
    canonical = args |> Map.delete("idempotency_key") |> canonical()

    :crypto.hash(:sha256, :erlang.term_to_binary({tool, canonical}))
    |> Base.encode16(case: :lower)
  end

  defp canonical(map) when is_map(map),
    do: map |> Enum.map(fn {k, v} -> {k, canonical(v)} end) |> Enum.sort()

  defp canonical(list) when is_list(list), do: Enum.map(list, &canonical/1)
  defp canonical(other), do: other
end
