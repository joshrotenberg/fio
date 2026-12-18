defmodule Fio.Agents.Requests do
  @moduledoc false
  # Idempotency for tools that start something.
  #
  # The first call with a key claims it, starts the work, and stores what it
  # started (a job id, an agent name) as soon as the start succeeds. A repeat
  # with the same tool and arguments gets the stored value back, and the
  # caller then reads the current state through its own access level, so a
  # repeat never returns a stale snapshot or someone else's view.
  #
  # Keys are scoped by access level and, for a named scoped principal, by
  # principal: a scoped caller cannot reach an admin's or another principal's
  # key. Callers of the shared scoped token share one key space.
  use Ecto.Schema

  import Ecto.Query, only: [from: 2]

  alias Fio.Repo

  # A claim with no stored value older than this was cut off (a crash, an
  # exit, a restart) and is free again. Starts take seconds at most.
  @stale_ms :timer.minutes(2)

  # Arguments that change how a call waits or is labelled, not what it starts.
  @ignored ~w(idempotency_key wait_seconds)

  @primary_key {:key, :string, autogenerate: false}
  schema "agents_requests" do
    field :tool, :string
    field :fingerprint, :string
    field :result, :string
    field :inserted_at, :utc_datetime_usec
  end

  @doc """
  Starts something at most once per key.

  `start` returns `{:ok, stored}` (a small map that names what was started)
  or `{:error, code, message}`. `present` turns `stored` into the reply, on
  the first call and on every repeat. A failed, raised or exited start frees
  the key.
  """
  def once(nil, _caller, _tool, _args, start, present), do: with_ok(start.(), present)

  def once(key, caller, tool, args, start, present) do
    scoped = key_scope(caller) <> ":" <> key
    fingerprint = fingerprint(tool, args)

    case claim(scoped, tool, fingerprint) do
      :claimed -> run(scoped, start, present)
      {:stored, stored} -> present.(stored)
      {:error, _, _} = error -> error
    end
  end

  defp claim(key, tool, fingerprint) do
    row = %{key: key, tool: tool, fingerprint: fingerprint, result: nil, inserted_at: now()}

    case Repo.insert_all(__MODULE__, [row], on_conflict: :nothing, conflict_target: :key) do
      {1, _} -> :claimed
      {0, _} -> existing(key, tool, fingerprint)
    end
  end

  defp existing(key, tool, fingerprint) do
    case Repo.get(__MODULE__, key) do
      %{tool: ^tool, fingerprint: ^fingerprint, result: result} when is_binary(result) ->
        {:stored, Jason.decode!(result)}

      %{result: nil, inserted_at: at} = row ->
        if DateTime.diff(now(), at, :millisecond) > @stale_ms do
          # Cut off before it stored anything: free it and claim again.
          Repo.delete_all(
            from r in __MODULE__,
              where: r.key == ^key and is_nil(r.result) and r.inserted_at == ^row.inserted_at
          )

          claim(key, tool, fingerprint)
        else
          in_flight_or_conflict(row, tool, fingerprint)
        end

      %{} ->
        {:error, :conflict, "idempotency_key was already used with other arguments"}

      nil ->
        claim(key, tool, fingerprint)
    end
  end

  defp in_flight_or_conflict(%{tool: tool, fingerprint: fingerprint}, tool, fingerprint),
    do: {:error, :unavailable, "a call with this idempotency_key is still starting; try again"}

  defp in_flight_or_conflict(_row, _tool, _fingerprint),
    do: {:error, :conflict, "idempotency_key was already used with other arguments"}

  defp run(key, start, present) do
    case start.() do
      # The start may have taken effect: keep the claim so a repeat waits
      # (until the stale-claim rule frees it) instead of starting twice.
      {:keep_claim, code, message} ->
        {:error, code, message}

      {:ok, stored} when is_map(stored) ->
        Repo.update_all(from(r in __MODULE__, where: r.key == ^key),
          set: [result: Jason.encode!(stored)]
        )

        present.(stored)

      other ->
        free(key)
        other
    end
  rescue
    e ->
      free(key)
      reraise e, __STACKTRACE__
  catch
    :exit, reason ->
      free(key)
      exit(reason)
  end

  defp free(key),
    do: Repo.delete_all(from r in __MODULE__, where: r.key == ^key and is_nil(r.result))

  defp with_ok({:ok, stored}, present), do: present.(stored)
  defp with_ok({:keep_claim, code, message}, _present), do: {:error, code, message}
  defp with_ok(other, _present), do: other

  defp now, do: DateTime.utc_now()

  @doc """
  Deletes stored keys older than `ttl_ms` (default: config `requests:
  [ttl_ms:]`, 24 hours). A repeat after that starts the work again. Claims
  still in flight are left to the stale-claim rule. Returns the count.
  """
  def prune(ttl_ms \\ ttl_ms()) do
    cutoff = DateTime.add(now(), -ttl_ms, :millisecond)

    {count, _} =
      Repo.delete_all(
        from r in __MODULE__, where: not is_nil(r.result) and r.inserted_at < ^cutoff
      )

    count
  end

  @doc false
  def ttl_ms do
    Application.get_env(:fio, Fio.Agents, [])
    |> Keyword.get(:requests, [])
    |> Keyword.get(:ttl_ms, :timer.hours(24))
  end

  @doc false
  def fingerprint(tool, args) do
    canonical = args |> Map.drop(@ignored) |> canonical()

    :crypto.hash(:sha256, :erlang.term_to_binary({tool, canonical}))
    |> Base.encode16(case: :lower)
  end

  defp canonical(map) when is_map(map),
    do: map |> Enum.map(fn {k, v} -> {k, canonical(v)} end) |> Enum.sort()

  defp canonical(list) when is_list(list), do: Enum.map(list, &canonical/1)
  defp canonical(other), do: other

  defp key_scope(%{"access" => access, "principal" => p})
       when is_binary(p) and p not in ["", access],
       do: "#{access}/#{p}"

  defp key_scope(caller), do: to_string(caller["access"])
end
